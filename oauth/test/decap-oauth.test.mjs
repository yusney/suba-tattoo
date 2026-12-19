// Black-box tests for the OAuth / contact sidecar: each test boots the real
// server in a child process on a free port, with fetch replaced by
// fake-upstream.mjs, and talks to it over HTTP.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { get } from "node:http";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";

const SIDECAR = fileURLToPath(new URL("../decap-oauth.mjs", import.meta.url));
const FAKE_UPSTREAM = new URL("./fake-upstream.mjs", import.meta.url).href;
// Upstream timeout used by the tests, and how long a test waits before it
// declares the sidecar hung.
const TEST_TIMEOUT_MS = 300;
const CLIENT_WAIT_MS = 5_000;

const running = new Set();
after(() => {
  for (const child of running) child.kill("SIGKILL");
});

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function startSidecar(env = {}) {
  const port = await freePort();
  const child = spawn(process.execPath, ["--import", FAKE_UPSTREAM, SIDECAR], {
    env: {
      PATH: process.env.PATH,
      OAUTH_CLIENT_ID: "test-client",
      OAUTH_CLIENT_SECRET: "test-secret",
      OAUTH_SIDECAR_PORT: String(port),
      OAUTH_UPSTREAM_TIMEOUT_MS: String(TEST_TIMEOUT_MS),
      RESEND_API_KEY: "re_test",
      CONTACT_TO_EMAIL: "studio@example.com",
      CONTACT_FROM_EMAIL: "web@example.com",
      TURNSTILE_SECRET_KEY: "turnstile-secret",
      ...env,
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  running.add(child);
  let stderr = "";
  child.stderr.setEncoding("utf8");
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`sidecar did not start:\n${stderr}`)), CLIENT_WAIT_MS);
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
      if (stderr.includes("listening on")) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once("exit", (code) => reject(new Error(`sidecar exited with ${code}:\n${stderr}`)));
  });
  return {
    base: `http://127.0.0.1:${port}`,
    stderr: () => stderr,
    events: () =>
      stderr
        .split("\n")
        .filter((line) => line.startsWith("{"))
        .map((line) => JSON.parse(line)),
    stop: () => {
      child.kill("SIGKILL");
      running.delete(child);
    },
  };
}

function request(url, init = {}) {
  return fetch(url, { redirect: "manual", signal: AbortSignal.timeout(CLIENT_WAIT_MS), ...init });
}

function postContact(base, ip = "203.0.113.10", body = validContact()) {
  return request(`${base}/api/contact`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "CF-Connecting-IP": ip },
    body: JSON.stringify(body),
  });
}

function validContact() {
  return {
    form: "contact",
    name: "Ana",
    email: "ana@example.com",
    body: "Hola",
    privacy_accepted: true,
    policy_version: "2026-01",
    "cf-turnstile-response": "token",
  };
}

async function startOAuth(base, ip = "203.0.113.20") {
  return request(`${base}/auth`, { headers: { "CF-Connecting-IP": ip } });
}

async function exchangeToken(base) {
  const started = await startOAuth(base);
  assert.equal(started.status, 302);
  const state = new URL(started.headers.get("location")).searchParams.get("state");
  return request(`${base}/auth/authorize`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code: "test-code", state }),
  });
}

function findEvent(sidecar, name) {
  return sidecar.events().find((event) => event.event === name);
}

// --- Upstream timeouts -----------------------------------------------------

test("a hanging Turnstile verification fails with 502 instead of holding the request", async () => {
  const sidecar = await startSidecar({ FAKE_HANG: "turnstile" });
  try {
    const res = await postContact(sidecar.base);
    assert.equal(res.status, 502);
    assert.deepEqual(await res.json(), { error: "captcha_verify_failed" });
    assert.equal(findEvent(sidecar, "contact_captcha_unreachable")?.errorType, "TimeoutError");
  } finally {
    sidecar.stop();
  }
});

test("a hanging Resend call fails with 502 instead of holding the request", async () => {
  const sidecar = await startSidecar({ FAKE_HANG: "resend" });
  try {
    const res = await postContact(sidecar.base);
    assert.equal(res.status, 502);
    assert.deepEqual(await res.json(), { error: "email_send_failed" });
    assert.equal(findEvent(sidecar, "contact_send_failed")?.errorType, "TimeoutError");
  } finally {
    sidecar.stop();
  }
});

test("a hanging GitHub token exchange fails with 502 instead of holding the request", async () => {
  const sidecar = await startSidecar({ FAKE_HANG: "github" });
  try {
    const res = await exchangeToken(sidecar.base);
    assert.equal(res.status, 502);
    assert.deepEqual(await res.json(), { error: "token_exchange_failed" });
    assert.equal(findEvent(sidecar, "oauth_github_unreachable")?.errorType, "TimeoutError");
  } finally {
    sidecar.stop();
  }
});

test("a Turnstile response whose body stalls fails with 502, not as a rejected captcha", async () => {
  const sidecar = await startSidecar({ FAKE_HANG_BODY: "turnstile" });
  try {
    const res = await postContact(sidecar.base);
    assert.equal(res.status, 502);
    assert.deepEqual(await res.json(), { error: "captcha_verify_failed" });
    assert.equal(findEvent(sidecar, "contact_captcha_unreachable")?.errorType, "TimeoutError");
  } finally {
    sidecar.stop();
  }
});

test("a Turnstile server error answers 502 and logs its HTTP status", async () => {
  const sidecar = await startSidecar({ FAKE_TURNSTILE: "503" });
  try {
    const res = await postContact(sidecar.base);
    assert.equal(res.status, 502);
    assert.deepEqual(await res.json(), { error: "captcha_verify_failed" });
    assert.equal(findEvent(sidecar, "contact_captcha_verify_http_error")?.status, 503);
    assert.equal(findEvent(sidecar, "oauth_unexpected_internal_error"), undefined);
  } finally {
    sidecar.stop();
  }
});

// --- Resend error logging --------------------------------------------------

test("a Resend rejection logs its status and error name, never the response body", async () => {
  const sidecar = await startSidecar({ FAKE_RESEND: "422" });
  try {
    const res = await postContact(sidecar.base);
    assert.equal(res.status, 502);
    assert.deepEqual(await res.json(), { error: "email_send_failed" });
    const event = findEvent(sidecar, "contact_send_failed");
    assert.equal(event?.upstreamStatus, 422);
    assert.equal(event?.upstreamError, "validation_error");
    assert.equal("upstreamBody" in event, false);
    assert.doesNotMatch(sidecar.stderr(), /leaked\.customer@example\.com/);
  } finally {
    sidecar.stop();
  }
});

// --- GET /auth throttle ----------------------------------------------------

test("GET /auth answers 429 after 20 starts from one IP in a minute, other IPs unaffected", async () => {
  const sidecar = await startSidecar();
  try {
    for (let i = 0; i < 20; i += 1) {
      const res = await startOAuth(sidecar.base, "198.51.100.1");
      assert.equal(res.status, 302, `start ${i + 1} should redirect`);
    }
    const limited = await startOAuth(sidecar.base, "198.51.100.1");
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get("retry-after"), "60");
    assert.ok(findEvent(sidecar, "oauth_auth_rate_limited"));

    const otherIp = await startOAuth(sidecar.base, "198.51.100.2");
    assert.equal(otherIp.status, 302);
  } finally {
    sidecar.stop();
  }
});

// --- Behavior that must not change -----------------------------------------

test("a valid contact submission is still sent and answers 200", async () => {
  const sidecar = await startSidecar();
  try {
    const res = await postContact(sidecar.base);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });
    assert.ok(findEvent(sidecar, "contact_send_succeeded"));
  } finally {
    sidecar.stop();
  }
});

test("the OAuth token exchange still returns the GitHub token", async () => {
  const sidecar = await startSidecar();
  try {
    const res = await exchangeToken(sidecar.base);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.access_token, "gho_test");
    assert.equal(body.provider, "github");
  } finally {
    sidecar.stop();
  }
});

test("POST /api/contact still answers 429 after 5 requests from one IP in a minute", async () => {
  const sidecar = await startSidecar();
  try {
    for (let i = 0; i < 5; i += 1) {
      const res = await postContact(sidecar.base, "192.0.2.50", {});
      assert.notEqual(res.status, 429, `request ${i + 1} should not be limited`);
    }
    const limited = await postContact(sidecar.base, "192.0.2.50", {});
    assert.equal(limited.status, 429);
    assert.deepEqual(await limited.json(), { error: "rate_limited" });
  } finally {
    sidecar.stop();
  }
});

// --- CSP violation report collector ----------------------------------------

function postCspReport(base, body, { ip = "203.0.113.30", contentType = "application/csp-report" } = {}) {
  return request(`${base}/api/csp-report`, {
    method: "POST",
    headers: { "Content-Type": contentType, "CF-Connecting-IP": ip },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

function cspEvents(sidecar) {
  return sidecar.events().filter((event) => event.event === "csp_violation");
}

test("a report-uri CSP report is logged without query strings or full blocked URLs", async () => {
  const sidecar = await startSidecar();
  try {
    const res = await postCspReport(sidecar.base, {
      "csp-report": {
        "document-uri": "https://www.subatattoo.es/galeria/?email=ana@example.com",
        "effective-directive": "script-src-elem",
        "violated-directive": "script-src-elem",
        "blocked-uri": "https://evil.example/steal.js?token=abc123",
        "source-file": "https://www.subatattoo.es/_astro/page.js?v=1",
        "line-number": 12,
        "column-number": 34,
        disposition: "report",
        "script-sample": "secret inline code",
      },
    });
    assert.equal(res.status, 204);
    assert.deepEqual(
      cspEvents(sidecar).map(({ event, directive, blocked, documentPath, sourceFile, line, column, disposition }) => ({
        event, directive, blocked, documentPath, sourceFile, line, column, disposition,
      })),
      [{
        event: "csp_violation",
        directive: "script-src-elem",
        blocked: "https://evil.example",
        documentPath: "/galeria/",
        sourceFile: "https://www.subatattoo.es/_astro/page.js",
        line: 12,
        column: 34,
        disposition: "report",
      }],
    );
    assert.doesNotMatch(sidecar.stderr(), /ana@example\.com|token=abc123|secret inline code/);
  } finally {
    sidecar.stop();
  }
});

test("a Reporting API batch logs one event per csp-violation and keeps keyword sources", async () => {
  const sidecar = await startSidecar();
  try {
    const res = await postCspReport(sidecar.base, [
      {
        type: "csp-violation",
        body: {
          documentURL: "https://www.subatattoo.es/admin/#/collections",
          effectiveDirective: "style-src-elem",
          blockedURL: "inline",
          disposition: "report",
        },
      },
      { type: "deprecation", body: { id: "something" } },
      {
        type: "csp-violation",
        body: {
          documentURL: "https://www.subatattoo.es/",
          effectiveDirective: "img-src",
          blockedURL: "data:image/png;base64,AAAA",
          disposition: "report",
        },
      },
    ], { contentType: "application/reports+json" });
    assert.equal(res.status, 204);
    assert.deepEqual(
      cspEvents(sidecar).map(({ directive, blocked, documentPath }) => ({ directive, blocked, documentPath })),
      [
        { directive: "style-src-elem", blocked: "inline", documentPath: "/admin/" },
        { directive: "img-src", blocked: "data", documentPath: "/" },
      ],
    );
  } finally {
    sidecar.stop();
  }
});

test("the CSP report endpoint rejects other methods, bad JSON and oversized bodies", async () => {
  const sidecar = await startSidecar();
  try {
    const get = await request(`${sidecar.base}/api/csp-report`);
    assert.equal(get.status, 405);
    assert.equal(get.headers.get("allow"), "POST");

    const badJson = await postCspReport(sidecar.base, "{not json");
    assert.equal(badJson.status, 400);

    const huge = await postCspReport(sidecar.base, { "csp-report": { "blocked-uri": "x".repeat(20_000) } });
    assert.equal(huge.status, 413);
    assert.equal(cspEvents(sidecar).length, 0);
  } finally {
    sidecar.stop();
  }
});

test("the CSP report endpoint answers 429 after 60 reports from one IP in a minute", async () => {
  const sidecar = await startSidecar();
  const report = { "csp-report": { "document-uri": "https://www.subatattoo.es/", "effective-directive": "img-src", "blocked-uri": "data" } };
  try {
    for (let i = 0; i < 60; i += 1) {
      const res = await postCspReport(sidecar.base, report, { ip: "198.51.100.77" });
      assert.equal(res.status, 204, `report ${i + 1} should be accepted`);
    }
    const limited = await postCspReport(sidecar.base, report, { ip: "198.51.100.77" });
    assert.equal(limited.status, 429);
    assert.equal(cspEvents(sidecar).length, 60);

    const otherIp = await postCspReport(sidecar.base, report, { ip: "198.51.100.78" });
    assert.equal(otherIp.status, 204);
  } finally {
    sidecar.stop();
  }
});

test("one CSP report request logs at most 20 violations", async () => {
  const sidecar = await startSidecar();
  try {
    const batch = Array.from({ length: 50 }, () => ({
      type: "csp-violation",
      body: { effectiveDirective: "img-src", blockedURL: "data", documentURL: "https://www.subatattoo.es/" },
    }));
    const res = await postCspReport(sidecar.base, batch, { contentType: "application/reports+json" });
    assert.equal(res.status, 204);
    assert.equal(cspEvents(sidecar).length, 20);
  } finally {
    sidecar.stop();
  }
});

test("CSP reports without a directive or blocked source are not logged", async () => {
  const sidecar = await startSidecar();
  try {
    const res = await postCspReport(sidecar.base, [
      { "csp-report": {} },
      { type: "csp-violation", body: { blockedURL: 42, effectiveDirective: ["x"] } },
    ], { contentType: "application/reports+json" });
    assert.equal(res.status, 204);
    assert.equal(cspEvents(sidecar).length, 0);
  } finally {
    sidecar.stop();
  }
});

test("a blocked source that is neither a URL nor a CSP keyword is logged as other", async () => {
  const sidecar = await startSidecar();
  try {
    const res = await postCspReport(sidecar.base, [
      { "csp-report": { "effective-directive": "img-src", "blocked-uri": "ana@example.com?token=zzz" } },
      { "csp-report": { "effective-directive": "script-src", "blocked-uri": "eval" } },
      { "csp-report": { "effective-directive": "script-src", "blocked-uri": "javascript:alert(1)" } },
    ], { contentType: "application/reports+json" });
    assert.equal(res.status, 204);
    assert.deepEqual(cspEvents(sidecar).map((event) => event.blocked), ["other", "eval", "javascript"]);
    assert.doesNotMatch(sidecar.stderr(), /ana@example\.com|token=zzz/);
  } finally {
    sidecar.stop();
  }
});

// --- Malformed request URLs ------------------------------------------------

// fetch() normalizes the path, so a raw one needs node:http.
function rawGet(base, path, headers = {}) {
  const { hostname, port } = new URL(base);
  return new Promise((resolve, reject) => {
    const req = get({ hostname, port, path, headers, signal: AbortSignal.timeout(CLIENT_WAIT_MS) }, (res) => {
      res.resume();
      res.once("end", () => resolve(res.statusCode));
    });
    req.once("error", reject);
  });
}

test("a malformed path or Host answers 400 instead of holding the connection", async () => {
  const sidecar = await startSidecar();
  try {
    assert.equal(await rawGet(sidecar.base, "//:/../auth"), 400);
    assert.equal(await rawGet(sidecar.base, "/health", { Host: "a b" }), 400);
    assert.equal(findEvent(sidecar, "oauth_unhandled_rejection"), undefined);
    assert.equal(findEvent(sidecar, "oauth_malformed_url")?.method, "GET");
    assert.equal(await rawGet(sidecar.base, "/health"), 200);
  } finally {
    sidecar.stop();
  }
});
