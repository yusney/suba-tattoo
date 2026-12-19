import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { URL, URLSearchParams } from "node:url";

const CLIENT_ID = process.env.OAUTH_CLIENT_ID;
const CLIENT_SECRET = process.env.OAUTH_CLIENT_SECRET;
// Overridable only so the tests can run several sidecars side by side;
// production always uses 3000 (nginx and entrypoint.sh expect it).
const PORT = Number(process.env.OAUTH_SIDECAR_PORT) || 3000;
const HOST = "127.0.0.1";
const STATE_TTL_MS = 5 * 60 * 1000;
// Hard cap on in-flight OAuth states. `/auth` is intentionally exempt from
// the contact rate limit (see note below), so without a cap a sustained
// flood could grow the Map for up to STATE_TTL_MS. When full, the OLDEST
// entries are evicted first (Map preserves insertion order): memory stays
// bounded and legitimate logins keep working — an evicted state only fails
// that single attempt, and the user retries.
const STATES_MAX = 10_000;
// Optional: transactional email via Resend. If any of the three is missing
// the sidecar still boots (so Decap keeps working), but POST /api/contact
// will respond 503 until all three are set.
const RESEND_API_KEY = process.env.RESEND_API_KEY;
const CONTACT_TO_EMAIL = process.env.CONTACT_TO_EMAIL;
const CONTACT_FROM_EMAIL = process.env.CONTACT_FROM_EMAIL;
const RESEND_API_URL = "https://api.resend.com/emails";
const REQUEST_BODY_LIMIT = 16_384;
// Every call to GitHub, Cloudflare Turnstile and Resend is aborted after this
// long, so a slow upstream cannot pile up open connections in the sidecar.
// Overridable only so the tests can use a short timeout.
const UPSTREAM_TIMEOUT_MS = Number(process.env.OAUTH_UPSTREAM_TIMEOUT_MS) || 10_000;
// Per-IP sliding-window rate limits, both over RATE_LIMIT_WINDOW_MS:
//   - POST /api/contact: CONTACT_RATE_LIMIT_MAX, it sends real email.
//   - GET /auth: AUTH_RATE_LIMIT_MAX, a coarse throttle. Each start stores a
//     state; without it one IP could flood the STATES_MAX cap and evict the
//     states of real logins. A person starts a login a handful of times.
// The callback and the token exchange (`/admin/callback`, POST `/auth`,
// `/auth/authorize`) stay EXEMPT: they only consume a state that /auth
// already created, and throttling them would break legitimate users behind
// flaky proxies / corporate gateways that retry the OAuth round-trip.
const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const CONTACT_RATE_LIMIT_MAX = 5;
const AUTH_RATE_LIMIT_MAX = 20;
// POST /api/csp-report: one page load can trigger several violations, so the
// cap is generous; past it, reports are dropped (they are telemetry only).
const CSP_REPORT_RATE_LIMIT_MAX = 60;
// Violations logged per request: a 16 KB batch could otherwise turn one
// request into hundreds of log lines.
const CSP_REPORTS_PER_REQUEST_MAX = 20;
// Values a browser sends instead of a URL for the blocked resource.
const CSP_KEYWORD_SOURCES = new Set(["inline", "eval", "wasm-eval", "trusted-types-policy", "trusted-types-sink", "self", "data", "blob"]);
/**
 * state -> { expiresAt: number, redirectUri: string }
 * We persist the redirectUri used at /auth GET so the callback GET and legacy
 * /auth POST can send the EXACT same redirect_uri to github.com.
 */
const states = new Map();
// ip -> array of request timestamps (ms). Pruned inline on each check.
const contactRateBuckets = new Map();
const authRateBuckets = new Map();
const cspReportRateBuckets = new Map();

if (!CLIENT_ID || !CLIENT_SECRET) {
  console.error("Missing required environment variables: OAUTH_CLIENT_ID and OAUTH_CLIENT_SECRET");
  process.exit(1);
}

if (!RESEND_API_KEY || !CONTACT_TO_EMAIL || !CONTACT_FROM_EMAIL) {
  // Non-fatal: the CMS proxy still works. /api/contact will return 503.
  console.error(
    "Email route disabled: set RESEND_API_KEY, CONTACT_TO_EMAIL and CONTACT_FROM_EMAIL to enable POST /api/contact."
  );
}

function respond(response, status, body, contentType = "text/plain; charset=utf-8", headers = {}) {
  response.writeHead(status, { "Content-Type": contentType, ...headers });
  response.end(body);
}

function stateFingerprint(state) {
  return typeof state === "string" && state
    ? createHash("sha256").update(state).digest("hex").slice(0, 12)
    : undefined;
}

function sanitizeLogValue(value) {
  if (typeof value !== "string") return value;
  return value.replace(/[\r\n\t]/g, " ").slice(0, 500);
}

function logEvent(event, fields = {}) {
  console.error(JSON.stringify({ timestamp: new Date().toISOString(), event, ...fields }));
}

function pruneStates() {
  const now = Date.now();
  for (const [state, entry] of states) {
    if (entry.expiresAt <= now) states.delete(state);
  }
}

function enforceStatesCapacity() {
  if (states.size < STATES_MAX) return;
  let evicted = 0;
  while (states.size >= STATES_MAX) {
    const oldest = states.keys().next();
    if (oldest.done) break;
    states.delete(oldest.value);
    evicted += 1;
  }
  logEvent("oauth_states_capacity_evicted", { evicted, size: states.size, max: STATES_MAX });
}

function stripIpv6Scope(ip) {
  // IPv6 link-local addresses may carry a zone identifier (e.g.
  // `fe80::1%eth0`); without stripping it the same client with a
  // different scope gets bucketed separately and bypasses the rate
  // limit. Canonical form: substring before any `%`.
  const zoneIdx = ip.indexOf("%");
  return zoneIdx === -1 ? ip : ip.substring(0, zoneIdx);
}

function getClientIp(request) {
  // The domain is proxied through Cloudflare, so CF-Connecting-IP carries the
  // true client IP. Cloudflare OVERWRITES this header on every request, which
  // makes it unspoofable from the browser — BUT only as long as the origin VPS
  // accepts traffic exclusively from Cloudflare's IP ranges. If the VPS port
  // 80/443 is reachable directly, an attacker can bypass Cloudflare and forge
  // CF-Connecting-IP. Lock the firewall to Cloudflare ranges (see DEPLOY.md).
  const cfConnectingIp = request.headers["cf-connecting-ip"];
  if (typeof cfConnectingIp === "string" && cfConnectingIp.trim()) {
    return stripIpv6Scope(cfConnectingIp.trim());
  }
  // Fallback for direct/dev traffic (local `astro dev` via the vite proxy).
  // Use the LAST hop of X-Forwarded-For: the entry appended by the nearest
  // proxy in the chain. WARNING: in the production chain (Cloudflare ->
  // Traefik -> nginx -> this sidecar) the last entry is the closest internal
  // proxy, NOT the visitor — production must rely on CF-Connecting-IP above.
  // This fallback is dev-only; if Cloudflare is ever removed, configure
  // nginx `real_ip` (or pass a single trusted header) instead of trusting
  // XFF hops. The FIRST hop is client-controlled and was trivially spoofable
  // (that bug let an attacker bypass the /api/contact rate limit and poison
  // the Turnstile remoteip + GDPR consent IP).
  const forwarded = request.headers["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded.trim()) {
    const last = forwarded.split(",").pop()?.trim();
    if (last) return stripIpv6Scope(last);
  }
  return stripIpv6Scope(request.socket?.remoteAddress ?? "unknown");
}

/**
 * Sliding-window limiter shared by every throttled route. Records the
 * request and returns true while `ip` is under `max` requests in the window.
 */
function takeRateLimitSlot(buckets, ip, max) {
  const now = Date.now();
  // Prune expired entries inline.
  for (const [key, timestamps] of buckets) {
    const fresh = timestamps.filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
    if (fresh.length === 0) buckets.delete(key);
    else buckets.set(key, fresh);
  }
  const fresh = buckets.get(ip) ?? [];
  if (fresh.length >= max) return false;
  fresh.push(now);
  buckets.set(ip, fresh);
  return true;
}

function checkContactRateLimit(ip, requestId) {
  if (!takeRateLimitSlot(contactRateBuckets, ip, CONTACT_RATE_LIMIT_MAX)) {
    logEvent("contact_rate_limited", { requestId, ip: sanitizeLogValue(ip) });
    return { ok: false, status: 429, error: "rate_limited" };
  }
  return { ok: true };
}

// Local-only fallback for development. Production origin must come ONLY
// from the PUBLIC_SITE_URL env var — no production URL may be hardcoded
// here, so a missing env var can never mint a redirect_uri for the live
// site. Matches the documented `astro dev` URL (see README).
const DEFAULT_PUBLIC_ORIGIN = "http://localhost:4321";

function getPublicOrigin() {
  // Allowlisted origin is the single source of truth. Never trust
  // X-Forwarded-Host / Host here: either header is client-controlled when
  // the origin is reachable directly, which would let an attacker forge the
  // redirect_uri handed to GitHub. PUBLIC_SITE_URL must match the OAuth App
  // callback registration exactly (scheme + host, no trailing slash).
  // A value of "false" (see .env.example) or empty counts as unset and
  // falls back to the localhost default, mirroring astro.config.mjs.
  const raw = typeof process.env.PUBLIC_SITE_URL === "string"
    ? process.env.PUBLIC_SITE_URL.trim().replace(/\/+$/, "")
    : "";
  const configured = raw && raw.toLowerCase() !== "false" ? raw : "";
  const origin = configured || DEFAULT_PUBLIC_ORIGIN;
  if (!origin) throw new Error("Missing public origin");
  try {
    return new URL(origin).origin;
  } catch {
    throw new Error("Invalid public origin");
  }
}

function callbackMessage(status, payload) {
  return `authorization:github:${status}:${JSON.stringify(payload)}`;
}

function callbackPage(message) {
  // Escape characters that could terminate the inline script if a future
  // provider ever returns a token containing HTML-significant characters.
  const serializedMessage = JSON.stringify(message).replace(/[<>&]/g, character => ({
    "<": "\\u003c",
    ">": "\\u003e",
    "&": "\\u0026",
  })[character]);

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>Authorizing Decap</title>
  </head>
  <body>
    <p>Authorizing Decap...</p>
    <script>
      const opener = window.opener;
      const openerOrigin = window.location.origin;
      const message = ${serializedMessage};
      const receiveMessage = event => {
        if (event.source !== opener || event.origin !== openerOrigin || event.data !== "authorizing:github") {
          return;
        }
        window.removeEventListener("message", receiveMessage, false);
        opener.postMessage(message, openerOrigin);
        window.close();
      };

      if (opener && !opener.closed) {
        window.addEventListener("message", receiveMessage, false);
        opener.postMessage("authorizing:github", openerOrigin);
        window.setTimeout(() => {
          window.removeEventListener("message", receiveMessage, false);
          window.close();
        }, 10000);
      } else {
        window.close();
      }
    </script>
  </body>
</html>`;
}

function respondCallback(response, status, message) {
  return respond(response, status, callbackPage(message), "text/html; charset=utf-8", {
    "Cache-Control": "no-store",
    "Content-Security-Policy": "default-src 'none'; script-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
    "Referrer-Policy": "no-referrer",
  });
}

async function readBody(request) {
  // Early Content-Length gate: reject oversized bodies before buffering the
  // stream, so a huge Content-Length cannot force us to allocate first.
  const contentLength = request.headers["content-length"];
  if (typeof contentLength === "string" && contentLength.trim() !== "") {
    const parsedLength = Number.parseInt(contentLength.trim(), 10);
    if (Number.isFinite(parsedLength) && parsedLength > REQUEST_BODY_LIMIT) {
      throw new Error("Request body too large");
    }
  }
  // Decode each chunk as UTF-8 BEFORE concatenation. Without this, Node
  // delivers Buffer chunks that we coerce to string via `body += chunk`,
  // and multi-byte chars (á é ñ ç ...) split across chunk boundaries are
  // corrupted by the default decoder.
  request.setEncoding("utf8");
  let body = "";
  for await (const chunk of request) {
    body += chunk;
    if (body.length > REQUEST_BODY_LIMIT) throw new Error("Request body too large");
  }
  return body;
}

async function exchangeCode({ code, state, requestId }) {
  pruneStates();
  const fingerprint = stateFingerprint(state);
  logEvent("oauth_token_exchange_received", {
    requestId,
    stateFingerprint: fingerprint,
    hasCode: Boolean(code),
    hasState: Boolean(state),
  });
  if (!code || !state) {
    const reason = !code && !state ? "missing_code_and_state" : !code ? "missing_code" : "missing_state";
    logEvent("oauth_invalid_request", { requestId, stateFingerprint: fingerprint, reason });
    return { ok: false, status: 400, error: "invalid_request" };
  }
  const stored = states.get(state);
  if (!stored) {
    logEvent("oauth_invalid_request", { requestId, stateFingerprint: fingerprint, reason: "unknown_or_expired_state" });
    return { ok: false, status: 400, error: "invalid_request" };
  }
  states.delete(state);
  let tokenResponse;
  let result;
  try {
    tokenResponse = await fetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: CLIENT_ID,
        client_secret: CLIENT_SECRET,
        code,
        redirect_uri: stored.redirectUri,
      }),
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
    result = await tokenResponse.json().catch(() => ({}));
  } catch (error) {
    logEvent("oauth_github_unreachable", {
      requestId,
      stateFingerprint: fingerprint,
      errorType: error instanceof Error ? error.name : "UnknownError",
    });
    return { ok: false, status: 502, error: "token_exchange_failed" };
  }
  const accessToken = result && typeof result === "object" ? result.access_token : undefined;
  const githubError = result && typeof result === "object" ? result.error : undefined;
  const githubErrorDescription = result && typeof result === "object" ? result.error_description : undefined;
  if (!tokenResponse.ok || typeof accessToken !== "string" || !accessToken) {
    logEvent("oauth_github_token_exchange_failed", {
      requestId,
      stateFingerprint: fingerprint,
      githubStatus: tokenResponse.status,
      githubError: sanitizeLogValue(githubError),
      githubErrorDescription: sanitizeLogValue(githubErrorDescription),
    });
    return {
      ok: false,
      status: 502,
      error: typeof githubError === "string" ? githubError : "token_exchange_failed",
      errorDescription: typeof githubErrorDescription === "string" ? githubErrorDescription : undefined,
    };
  }
  logEvent("oauth_token_exchange_succeeded", {
    requestId,
    stateFingerprint: fingerprint,
    githubStatus: tokenResponse.status,
  });
  return { ok: true, token: accessToken };
}

async function handleTokenExchange(request, response, requestId) {
  const contentType = request.headers["content-type"] ?? "";
  const body = await readBody(request);
  let params;
  if (contentType.includes("application/json")) {
    try {
      params = Object.fromEntries(Object.entries(JSON.parse(body)));
    } catch {
      logEvent("oauth_invalid_request", { requestId, reason: "invalid_json" });
      return respond(response, 400, JSON.stringify({ error: "invalid_request" }), "application/json");
    }
  } else {
    params = Object.fromEntries(new URLSearchParams(body));
  }
  const exchange = await exchangeCode({ code: params.code, state: params.state, requestId });

  if (!exchange.ok) {
    return respond(
      response,
      exchange.status,
      JSON.stringify({ error: exchange.error, error_description: exchange.errorDescription }),
      "application/json"
    );
  }

  return respond(
    response,
    200,
    JSON.stringify({
      access_token: exchange.token,
      provider: "github",
      token_type: "bearer",
      scope: "repo"
    }),
    "application/json"
  );
}

async function handleCallback(url, response, requestId) {
  const provider = url.searchParams.get("provider");
  if (provider !== "github") {
    logEvent("oauth_invalid_request", { requestId, reason: "invalid_provider" });
    return respondCallback(response, 400, callbackMessage("error", { error: "invalid_provider" }));
  }

  const exchange = await exchangeCode({
    code: url.searchParams.get("code"),
    state: url.searchParams.get("state"),
    requestId,
  });
  if (!exchange.ok) {
    return respondCallback(response, exchange.status, callbackMessage("error", { error: exchange.error }));
  }

  return respondCallback(response, 200, callbackMessage("success", { token: exchange.token }));
}

// =============================================================================
// /api/contact — transactional email via Resend
// =============================================================================
// Accepts two payload shapes:
//   - contact:  { form: "contact", name, email, body, style, description, website }
//   - booking:  { form: "booking", nombre, email, telefono, estilo, zona,
//                            tamano, fecha, descripcion, sitio_web }
// `website` / `sitio_web` are honeypots — any non-empty value silently returns
// 200 without sending. Reply-To is set to the sender's email so the studio can
// hit "Reply" in their mail client and reach the customer directly.

const FORBIDDEN_PAYLOAD_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// mirrors src/lib/forms.ts (sidecar is plain Node, no TS transpilation)
const PHONE_STRIP_RE = /[\s+\-()]/g;
const PHONE_DIGIT_RE = /\d/g;
function isValidPhone(value) {
  const stripped = value.replace(PHONE_STRIP_RE, "");
  const digitCount = (stripped.match(PHONE_DIGIT_RE) ?? []).length;
  return digitCount >= 6;
}
function isValidDateString(value) {
  const trimmed = value.trim();
  if (!trimmed) return true;
  return !Number.isNaN(Date.parse(trimmed));
}

const CONTACT_FIELD_CONFIG = {
  contact: {
    required: ["name", "email"],
    optional: ["body", "style", "description", "website"],
    maxLengths: { name: 100, email: 200, body: 5000, style: 200, description: 5000, website: 500 },
    subjectPrefix: "Contacto web",
    honeypot: "website",
  },
  booking: {
    required: ["nombre", "email", "telefono"],
    optional: ["estilo", "zona", "tamano", "fecha", "descripcion", "sitio_web"],
    maxLengths: {
      nombre: 100, email: 200, telefono: 50,
      estilo: 200, zona: 200, tamano: 200, fecha: 50,
      descripcion: 5000, sitio_web: 500,
    },
    subjectPrefix: "Reserva web",
    honeypot: "sitio_web",
  },
};

function escapeHtml(value) {
  if (typeof value !== "string") return "";
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function detectContactKind(payload) {
  if (payload.form === "contact" || payload.form === "booking") return payload.form;
  if (typeof payload.nombre === "string") return "booking";
  if (typeof payload.name === "string") return "contact";
  return undefined;
}

function validateContactPayload(kind, payload) {
  const config = CONTACT_FIELD_CONFIG[kind];
  const errors = [];

  const checkField = (field, { required, maxLength }) => {
    const value = payload[field];
    if (value === undefined || value === null) {
      if (required) errors.push({ field, reason: "missing" });
      return;
    }
    if (typeof value !== "string") {
      errors.push({ field, reason: "invalid_type" });
      return;
    }
    const trimmed = value.trim();
    if (!trimmed) {
      if (required) errors.push({ field, reason: "missing" });
      return;
    }
    if (typeof maxLength === "number" && trimmed.length > maxLength) {
      errors.push({ field, reason: "too_long", max: maxLength });
    }
  };

  for (const field of config.required) {
    checkField(field, { required: true, maxLength: config.maxLengths[field] });
  }
  for (const field of config.optional) {
    checkField(field, { required: false, maxLength: config.maxLengths[field] });
  }

  if (typeof payload.email === "string" && payload.email.trim() && !EMAIL_REGEX.test(payload.email.trim())) {
    if (!errors.some(e => e.field === "email")) errors.push({ field: "email", reason: "invalid_format" });
  }

  if (kind === "booking") {
    if (typeof payload.telefono === "string" && payload.telefono.trim() && !isValidPhone(payload.telefono)) {
      if (!errors.some(e => e.field === "telefono")) errors.push({ field: "telefono", reason: "invalid_format" });
    }
    if (typeof payload.fecha === "string" && payload.fecha.trim() && !isValidDateString(payload.fecha)) {
      if (!errors.some(e => e.field === "fecha")) errors.push({ field: "fecha", reason: "invalid_format" });
    }
  }

  return errors;
}

function honeypotTripped(kind, payload) {
  const field = CONTACT_FIELD_CONFIG[kind].honeypot;
  const value = payload[field];
  return typeof value === "string" && value.trim() !== "";
}

function buildContactEmailHtml(kind, payload) {
  const config = CONTACT_FIELD_CONFIG[kind];
  const fields = [...config.required, ...config.optional].filter(f => f !== config.honeypot);
  const rows = fields
    .filter(f => f !== "email")
    .map((field) => {
      const value = payload[field];
      if (typeof value !== "string" || !value.trim()) return "";
      return `<tr><td style="padding:6px 12px;font-weight:bold;text-transform:uppercase;color:#555;border-bottom:1px solid #eee;font-size:12px;letter-spacing:0.05em;">${escapeHtml(field)}</td><td style="padding:6px 12px;border-bottom:1px solid #eee;font-size:14px;">${escapeHtml(value)}</td></tr>`;
    })
    .filter(Boolean)
    .join("");

  return `<!doctype html><html><body style="font-family:Helvetica,Arial,sans-serif;color:#111;background:#fafafa;padding:24px;margin:0;">
<div style="max-width:600px;margin:0 auto;background:#fff;padding:24px;border:1px solid #e5e5e5;">
<h2 style="margin:0 0 16px;font-size:16px;text-transform:uppercase;letter-spacing:0.05em;color:#000;">${escapeHtml(config.subjectPrefix)}</h2>
<p style="margin:0 0 16px;color:#666;font-size:13px;">Nuevo mensaje desde el formulario web del sitio.</p>
<table style="width:100%;border-collapse:collapse;">${rows ? `<tbody>${rows}</tbody>` : ""}</table>
<p style="margin-top:24px;font-size:12px;color:#999;">Remitente: <a href="mailto:${escapeHtml(payload.email)}" style="color:#999;">${escapeHtml(payload.email)}</a></p>
</div></body></html>`;
}

function bodyFingerprint(rawBody) {
  return createHash("sha256").update(rawBody).digest("hex");
}

async function sendContactEmail({ kind, payload, rawBody, requestId }) {
  if (!RESEND_API_KEY || !CONTACT_TO_EMAIL || !CONTACT_FROM_EMAIL) {
    logEvent("contact_not_configured", { requestId });
    return { ok: false, status: 503, error: "email_not_configured" };
  }
  const html = buildContactEmailHtml(kind, payload);
  const subject = `${CONTACT_FIELD_CONFIG[kind].subjectPrefix} · ${payload.email}`;
  const idempotencyKey = bodyFingerprint(rawBody);
  try {
    const res = await fetch(RESEND_API_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${RESEND_API_KEY}`,
        "Content-Type": "application/json",
        "Idempotency-Key": idempotencyKey,
      },
      body: JSON.stringify({
        from: CONTACT_FROM_EMAIL,
        to: [CONTACT_TO_EMAIL],
        reply_to: payload.email,
        subject,
        html,
      }),
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
    if (!res.ok) {
      // Keep only Resend's error `name` (e.g. "validation_error"): its
      // `message` can echo the visitor's address or other submitted data.
      const errorBody = await res.json().catch(() => ({}));
      const upstreamError = typeof errorBody?.name === "string" ? errorBody.name : undefined;
      return { ok: false, status: 502, error: "email_send_failed", upstreamStatus: res.status, upstreamError };
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, status: 502, error: "email_send_failed", errorType: error instanceof Error ? error.name : "UnknownError" };
  }
}

async function handleContact(request, response, requestId) {
  if (request.method !== "POST") {
    response.setHeader("Allow", "POST");
    return respond(response, 405, JSON.stringify({ error: "method_not_allowed" }), "application/json", { "Allow": "POST" });
  }

  const rate = checkContactRateLimit(getClientIp(request), requestId);
  if (!rate.ok) {
    return respond(response, rate.status, JSON.stringify({ error: rate.error }), "application/json");
  }

  let rawBody;
  try {
    rawBody = await readBody(request);
  } catch (error) {
    logEvent("contact_body_too_large", { requestId, errorType: error instanceof Error ? error.name : "UnknownError" });
    return respond(response, 413, JSON.stringify({ error: "payload_too_large" }), "application/json");
  }

  let parsed;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    logEvent("contact_invalid_json", { requestId });
    return respond(response, 400, JSON.stringify({ error: "invalid_request", details: [{ reason: "invalid_json" }] }), "application/json");
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    logEvent("contact_invalid_request", { requestId, reason: "invalid_payload" });
    return respond(response, 400, JSON.stringify({ error: "invalid_request", details: [{ reason: "invalid_payload" }] }), "application/json");
  }

  for (const key of Object.keys(parsed)) {
    if (FORBIDDEN_PAYLOAD_KEYS.has(key)) {
      logEvent("contact_invalid_request", { requestId, reason: "forbidden_key", key: sanitizeLogValue(key) });
      // 400 without details — we don't reveal which reserved key tripped.
      return respond(response, 400, JSON.stringify({ error: "invalid_request" }), "application/json");
    }
  }

  const kind = detectContactKind(parsed);
  if (!kind) {
    logEvent("contact_invalid_request", { requestId, reason: "unknown_form_kind" });
    return respond(response, 400, JSON.stringify({ error: "invalid_request", details: [{ reason: "unknown_form_kind" }] }), "application/json");
  }

  // =====================================================================
  // GDPR/LOPDGDD consent gate (Art. 13 RGPD + Art. 11 LOPDGDD).
  // The privacy_accepted boolean must be explicitly true — anything else
  // (missing, false, "false", null, undefined) is rejected. This is the
  // authoritative gate; the client-side checkbox is for UX only.
  // Placed BEFORE validateContactPayload so a privacy rejection does not
  // leak field-level detail (a privacy violation is not per-field).
  // =====================================================================
  const privacyAccepted = parsed["privacy_accepted"];
  if (privacyAccepted !== true) {
    logEvent("contact_privacy_rejected", {
      requestId,
      kind,
      rawValue: sanitizeLogValue(typeof privacyAccepted === "string" ? privacyAccepted : JSON.stringify(privacyAccepted)),
    });
    return respond(response, 400, JSON.stringify({ error: "privacy_required" }), "application/json");
  }

  const errors = validateContactPayload(kind, parsed);
  if (errors.length > 0) {
    logEvent("contact_invalid_request", {
      requestId,
      kind,
      errors: errors.map(e => sanitizeLogValue(JSON.stringify(e))),
    });
    return respond(response, 400, JSON.stringify({ error: "invalid_request", details: errors }), "application/json");
  }

  // =====================================================================
  // Cloudflare Turnstile verification — server-side check that the
  // submission came from a real browser, not a bot. Defense-in-depth
  // alongside the honeypot (silent 200) and the per-IP rate limit.
  // Sits AFTER payload validation (don't waste a Cloudflare round-trip
  // on garbage) but BEFORE the honeypot (so a captcha rejection is not
  // masked as a silent 200).
  // =====================================================================
  const captchaToken = typeof parsed["cf-turnstile-response"] === "string"
    ? parsed["cf-turnstile-response"]
    : "";

  if (!captchaToken) {
    logEvent("contact_captcha_missing", { requestId });
    return respond(response, 400, JSON.stringify({ error: "captcha_required" }), "application/json");
  }

  const captchaSecret = process.env.TURNSTILE_SECRET_KEY;
  if (!captchaSecret) {
    if (process.env.NODE_ENV === "production") {
      console.error("[handleContact] TURNSTILE_SECRET_KEY missing in production — rejecting all submissions for safety");
      return respond(response, 503, JSON.stringify({ error: "captcha_misconfigured" }), "application/json");
    }
    console.warn("[handleContact] TURNSTILE_SECRET_KEY not set, skipping captcha verification (dev mode)");
  } else {
    let verifyRes;
    let verifyData;
    try {
      verifyRes = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          secret: captchaSecret,
          response: captchaToken,
          remoteip: getClientIp(request),
        }),
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });
      // Read the body inside the try: the timeout also covers it, and a
      // stalled body is an unreachable Turnstile, not a rejected captcha.
      verifyData = verifyRes.ok ? await verifyRes.json() : undefined;
    } catch (error) {
      logEvent("contact_captcha_unreachable", {
        requestId,
        errorType: error instanceof Error ? error.name : "UnknownError",
      });
      return respond(response, 502, JSON.stringify({ error: "captcha_verify_failed" }), "application/json");
    }

    if (!verifyRes.ok) {
      logEvent("contact_captcha_verify_http_error", { requestId, status: verifyRes.status });
      return respond(response, 502, JSON.stringify({ error: "captcha_verify_failed" }), "application/json");
    }

    if (!verifyData?.success) {
      logEvent("contact_captcha_rejected", {
        requestId,
        errors: sanitizeLogValue(JSON.stringify(verifyData?.["error-codes"] ?? [])),
      });
      return respond(response, 403, JSON.stringify({ error: "captcha_rejected" }), "application/json");
    }
    // Defense in depth: Turnstile tokens are domain-bound, and the siteverify
    // response reports the hostname where the challenge was solved. Reject a
    // token minted for a different hostname. Production-only: Cloudflare's
    // test keys return placeholder hostnames, which would break dev flows.
    if (process.env.NODE_ENV === "production") {
      let expectedHostname;
      try {
        expectedHostname = new URL(getPublicOrigin()).hostname;
      } catch {
        expectedHostname = undefined;
      }
      const solvedHostname = typeof verifyData.hostname === "string" ? verifyData.hostname : "";
      if (expectedHostname && solvedHostname && solvedHostname !== expectedHostname) {
        logEvent("contact_captcha_hostname_mismatch", {
          requestId,
          hostname: sanitizeLogValue(solvedHostname),
        });
        return respond(response, 403, JSON.stringify({ error: "captcha_rejected" }), "application/json");
      }
    }
    logEvent("contact_captcha_verified", { requestId });
  }

  // =====================================================================
  // GDPR consent evidence (RGPD Art. 5.2 + LOPDGDD Art. 24).
  // Once we have a verified captcha + the privacy checkbox ticked, log
  // a durable record of the consent: which policy version, when, from
  // which IP, for which kind. This is the on-disk trail the AEPD would
  // ask for if they ever audit a complaint.
  // =====================================================================
  logEvent("consent_recorded", {
    requestId,
    kind,
    policy_version: sanitizeLogValue(typeof parsed["policy_version"] === "string" ? parsed["policy_version"] : String(parsed["policy_version"] ?? "")),
    ip: sanitizeLogValue(getClientIp(request)),
  });

  if (honeypotTripped(kind, parsed)) {
    // Silently accept. Do not log as an error — don't tip off spammers.
    return respond(response, 200, JSON.stringify({ ok: true }), "application/json");
  }

  const send = await sendContactEmail({ kind, payload: parsed, rawBody, requestId });
  if (!send.ok) {
    logEvent("contact_send_failed", {
      requestId,
      kind,
      upstreamStatus: send.upstreamStatus,
      upstreamError: sanitizeLogValue(send.upstreamError),
      errorType: send.errorType,
    });
    return respond(response, send.status, JSON.stringify({ error: send.error }), "application/json");
  }

  logEvent("contact_send_succeeded", { requestId, kind });
  return respond(response, 200, JSON.stringify({ ok: true }), "application/json");
}

// =====================================================================
// CSP violation reports (Content-Security-Policy `report-uri`).
// Browsers send either the legacy `application/csp-report` shape
// ({ "csp-report": { "blocked-uri": ... } }) or a Reporting API batch
// (`application/reports+json`: [{ type: "csp-violation", body: {...} }]).
// Each violation becomes one `csp_violation` log line. Only what is needed
// to tune the policy is kept: URLs lose their query string and fragment
// (they can carry emails or tokens), the blocked resource is reduced to its
// origin or keyword, and script samples and client IPs are never logged.
// =====================================================================

function safeUrl(value) {
  if (typeof value !== "string" || !value) return undefined;
  try {
    return new URL(value);
  } catch {
    return undefined;
  }
}

/**
 * Origin of a blocked URL, its scheme (data, javascript...), or a known CSP
 * keyword. Anything else is reduced to "other": only a forged report sends
 * free text here, and it must not reach the logs.
 */
function cspBlockedSource(value) {
  if (typeof value !== "string" || !value) return undefined;
  if (CSP_KEYWORD_SOURCES.has(value)) return value;
  const url = safeUrl(value);
  if (!url) return "other";
  return sanitizeLogValue(url.host ? `${url.protocol}//${url.host}` : url.protocol.replace(/:$/, "").slice(0, 30));
}

function cspUrlWithoutQuery(value) {
  const url = safeUrl(value);
  return url && url.host ? sanitizeLogValue(`${url.protocol}//${url.host}${url.pathname}`) : undefined;
}

function cspNumber(value) {
  return Number.isInteger(value) && value >= 0 ? value : undefined;
}

function normalizeCspReport(report) {
  if (!report || typeof report !== "object") return undefined;
  const legacy = report["csp-report"];
  if (legacy && typeof legacy === "object") {
    return {
      directive: legacy["effective-directive"] ?? legacy["violated-directive"],
      blocked: legacy["blocked-uri"],
      document: legacy["document-uri"],
      sourceFile: legacy["source-file"],
      line: legacy["line-number"],
      column: legacy["column-number"],
      disposition: legacy.disposition,
    };
  }
  if (report.type === "csp-violation" && report.body && typeof report.body === "object") {
    const body = report.body;
    return {
      directive: body.effectiveDirective,
      blocked: body.blockedURL,
      document: body.documentURL,
      sourceFile: body.sourceFile,
      line: body.lineNumber,
      column: body.columnNumber,
      disposition: body.disposition,
    };
  }
  return undefined;
}

async function handleCspReport(request, response, requestId) {
  if (request.method !== "POST") {
    return respond(response, 405, "method not allowed", "text/plain; charset=utf-8", { "Allow": "POST" });
  }
  if (!takeRateLimitSlot(cspReportRateBuckets, getClientIp(request), CSP_REPORT_RATE_LIMIT_MAX)) {
    return respond(response, 429, "too many requests", "text/plain; charset=utf-8", {
      "Retry-After": String(RATE_LIMIT_WINDOW_MS / 1000),
    });
  }
  let parsed;
  try {
    parsed = JSON.parse(await readBody(request));
  } catch (error) {
    const tooLarge = error instanceof Error && error.message === "Request body too large";
    return respond(response, tooLarge ? 413 : 400, tooLarge ? "payload too large" : "invalid report", "text/plain; charset=utf-8");
  }
  const reports = (Array.isArray(parsed) ? parsed : [parsed]).slice(0, CSP_REPORTS_PER_REQUEST_MAX);
  for (const report of reports) {
    const violation = normalizeCspReport(report);
    if (!violation) continue;
    const directive = typeof violation.directive === "string" ? sanitizeLogValue(violation.directive.slice(0, 50)) : undefined;
    const blocked = cspBlockedSource(violation.blocked);
    // A report with neither field says nothing useful about the policy.
    if (!directive && !blocked) continue;
    logEvent("csp_violation", {
      requestId,
      directive,
      blocked,
      documentPath: safeUrl(violation.document) ? sanitizeLogValue(safeUrl(violation.document).pathname) : undefined,
      sourceFile: cspUrlWithoutQuery(violation.sourceFile),
      line: cspNumber(violation.line),
      column: cspNumber(violation.column),
      disposition: violation.disposition === "enforce" || violation.disposition === "report" ? violation.disposition : undefined,
    });
  }
  response.writeHead(204);
  return response.end();
}

const server = createServer(async (request, response) => {
  const requestId = randomBytes(6).toString("hex");
  let url;
  try {
    url = new URL(request.url ?? "/", `http://${request.headers.host ?? HOST}`);
  } catch {
    // A path like `//:/../auth` or an invalid Host is not a parsable URL.
    // Answer here: an escaped rejection would leave the connection open.
    logEvent("oauth_malformed_url", { requestId, method: request.method });
    return respond(response, 400, "bad request");
  }
  logEvent("oauth_request_received", { requestId, method: request.method, path: url.pathname });

  try {
    if (request.method === "GET" && url.pathname === "/health") {
      return respond(response, 200, "ok");
    }

    if (request.method === "GET" && url.pathname === "/auth") {
      if (!takeRateLimitSlot(authRateBuckets, getClientIp(request), AUTH_RATE_LIMIT_MAX)) {
        logEvent("oauth_auth_rate_limited", { requestId, ip: sanitizeLogValue(getClientIp(request)) });
        return respond(response, 429, "too many requests", "text/plain; charset=utf-8", {
          "Retry-After": String(RATE_LIMIT_WINDOW_MS / 1000),
        });
      }
      pruneStates();
      enforceStatesCapacity();
      // Decap 3.x's popup-side completeAuth parses the `state` URL parameter
      // as JSON and reads the `.nonce` field. A plain string causes the
      // parse to fail silently, no token exchange POST is made, and the
      // popup closes back to the Login screen. Generate state as a JSON
      // object with a `nonce` field. (GitHub echoes whatever we put in
      // the authorize URL back to us unchanged in /admin/callback.)
      const stateString = JSON.stringify({ nonce: randomBytes(32).toString("hex") });
      // redirect_uri comes from the allowlisted PUBLIC_SITE_URL origin
      // (localhost fallback in dev), never from Host headers, so it always
      // matches the OAuth App's registered callback URL.
      // Keep the callback path already registered in the GitHub OAuth App.
      const redirectUri = `${getPublicOrigin()}/admin/callback?provider=github`;
      states.set(stateString, { expiresAt: Date.now() + STATE_TTL_MS, redirectUri });
      logEvent("oauth_authorization_started", {
        requestId,
        stateFingerprint: stateFingerprint(stateString),
        redirectOrigin: new URL(redirectUri).origin,
        stateTtlMs: STATE_TTL_MS,
      });
      const target = new URL("https://github.com/login/oauth/authorize");
      target.search = new URLSearchParams({ client_id: CLIENT_ID, redirect_uri: redirectUri, scope: "repo", state: stateString }).toString();
      response.writeHead(302, { Location: target.toString() });
      return response.end();
    }

    if (request.method === "GET" && (url.pathname === "/callback" || url.pathname === "/admin/callback")) {
      await handleCallback(url, response, requestId);
      return;
    }

    // Token exchange. Decap calls both /auth (legacy) and /auth/authorize
    // (current v3.x) depending on apiURL form. We accept either.
    if (request.method === "POST" && (url.pathname === "/auth" || url.pathname === "/auth/authorize")) {
      await handleTokenExchange(request, response, requestId);
      return;
    }

    // CSP violation reports from the report-only policies in nginx.conf.
    if (url.pathname === "/api/csp-report") {
      return handleCspReport(request, response, requestId);
    }

    // Contact / booking form submission → transactional email via Resend.
    // All methods handled inside (returns 405 for non-POST).
    if (url.pathname === "/api/contact") {
      return handleContact(request, response, requestId);
    }

    return respond(response, 404, "not found");
  } catch (error) {
    logEvent("oauth_unexpected_internal_error", {
      requestId,
      errorType: error instanceof Error ? error.name : "UnknownError",
    });
    return respond(response, 500, JSON.stringify({ error: "internal_server_error" }), "application/json");
  }
});

/**
 * Extract a structured description of any thrown/rejected value. Used by
 * the unhandledRejection safety net so transient failures to GitHub log
 * a clean error record instead of crashing the process.
 *
 * Typed for JSDoc so an IDE / tsc --checkJs flags mismatches at the call
 * site if `logEvent` ever changes shape. `reason` is typed as `unknown`
 * because Node declares it that way — anything can be thrown/rejected.
 * @param {unknown} reason
 * @returns {{ type: string, message: string }}
 */
function describeRejection(reason) {
  if (reason instanceof Error) {
    return { type: reason.name, message: reason.message };
  }
  return { type: "UnknownError", message: String(reason) };
}

// Safety net for any promise rejection that escapes the router's try/catch.
// In Node 15+, the default for unhandled rejections is to throw — which kills
// the process and triggers a Docker restart. We log instead, so a transient
// fetch failure (e.g. GitHub is briefly down) degrades each request to a 500
// instead of taking the whole sidecar down. The router-level await above is
// the real fix; this is defense in depth in case a future route forgets.
process.on("unhandledRejection", (reason) => {
  const { type, message } = describeRejection(reason);
  logEvent("oauth_unhandled_rejection", {
    errorType: type,
    errorMessage: message,
  });
});

server.listen(PORT, HOST, () => console.error(`Decap OAuth listening on http://${HOST}:${PORT}`));
