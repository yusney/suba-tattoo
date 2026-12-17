// Preloaded with `node --import` by the sidecar tests: replaces global fetch
// so the sidecar never reaches GitHub, Cloudflare or Resend.
//   FAKE_HANG     comma-separated upstreams that never answer (turnstile,
//                 resend, github); only an AbortSignal can end those calls
//   FAKE_RESEND   "422" makes Resend reject the email with a body that
//                 contains personal data

const hanging = new Set((process.env.FAKE_HANG ?? "").split(",").filter(Boolean));

const UPSTREAMS = [
  ["turnstile", "https://challenges.cloudflare.com/"],
  ["resend", "https://api.resend.com/"],
  ["github", "https://github.com/login/oauth/access_token"],
];

function hang(signal) {
  return new Promise((_resolve, reject) => {
    if (!signal) return;
    if (signal.aborted) return reject(signal.reason);
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

globalThis.fetch = async (input, init = {}) => {
  const url = String(input);
  const upstream = UPSTREAMS.find(([, prefix]) => url.startsWith(prefix))?.[0];
  if (!upstream) throw new Error(`Unexpected upstream call in test: ${url}`);
  if (hanging.has(upstream)) return hang(init.signal);
  if (upstream === "turnstile") return json(200, { success: true, hostname: "localhost" });
  if (upstream === "resend") {
    if (process.env.FAKE_RESEND === "422") {
      return json(422, {
        name: "validation_error",
        message: "Invalid `reply_to` field: leaked.customer@example.com",
      });
    }
    return json(200, { id: "email_123" });
  }
  return json(200, { access_token: "gho_test" });
};
