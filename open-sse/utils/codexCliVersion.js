// Live Codex CLI version for the codex_cli_rs/x.y.z fingerprint.
// Gateways (and OpenAI's own backend, e.g. GPT 6.3 needs >= 0.177.0) gate on
// client version, so a hardcoded version goes stale with every release. We
// resolve the latest published @openai/codex from npm, cache it, and never go
// below the bundled fallback.
//
// Override: CODEX_CLI_VERSION env pins a version and disables the lookup.

const NPM_URL = "https://registry.npmjs.org/@openai/codex/latest";
const TTL_MS = 6 * 60 * 60 * 1000;
const RETRY_MS = 10 * 60 * 1000;
const TIMEOUT_MS = 3000;
const VERSION_RE = /^\d+\.\d+\.\d+$/;

// Sanity floor: a module that loads before shared.js must still send a real
// version, never a placeholder a gateway would reject as too old.
let fallback = "0.177.4";
let current = null;
let nextCheckAt = 0;
let inflight = null;

const pinned = typeof process !== "undefined" && VERSION_RE.test(process.env?.CODEX_CLI_VERSION || "")
  ? process.env.CODEX_CLI_VERSION
  : null;

function cmp(a, b) {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i];
  return 0;
}

export function setCodexCliFallback(version) {
  if (VERSION_RE.test(version) && cmp(version, fallback) > 0) fallback = version;
}

export function getCodexCliVersion() {
  if (pinned) return pinned;
  return current && cmp(current, fallback) > 0 ? current : fallback;
}

async function lookup(fetchImpl) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetchImpl(NPM_URL, { signal: ctrl.signal, headers: { Accept: "application/json" } });
    if (!res.ok) throw new Error(`npm ${res.status}`);
    const version = (await res.json())?.version;
    if (!VERSION_RE.test(version || "")) throw new Error("bad version");
    current = version;
    nextCheckAt = Date.now() + TTL_MS;
  } catch {
    nextCheckAt = Date.now() + RETRY_MS;
  } finally {
    clearTimeout(timer);
    inflight = null;
  }
}

// Refresh if stale. Awaits at most TIMEOUT_MS; failures keep the last known value.
export async function ensureCodexCliVersion(fetchImpl) {
  if (pinned || Date.now() < nextCheckAt) return getCodexCliVersion();
  if (!inflight) inflight = lookup(fetchImpl);
  await inflight;
  return getCodexCliVersion();
}

const UA_RE = /codex_cli_rs\/\d+\.\d+\.\d+/g;
const VERSION_HEADER = "version";

// Rewrite the codex identity version in header values (object, Headers or array).
// Only touches the codex User-Agent token and the dedicated `version` header, so
// an unrelated provider reusing a generic key is left alone.
export function applyCodexCliVersion(headers) {
  if (!headers) return headers;
  const v = getCodexCliVersion();
  if (!VERSION_RE.test(v)) return headers;
  const fix = (val) => (typeof val === "string" ? val.replace(UA_RE, `codex_cli_rs/${v}`) : val);
  const fixVersion = (name, val) =>
    typeof val === "string" && String(name).toLowerCase() === VERSION_HEADER && VERSION_RE.test(val.trim())
      ? v
      : val;

  if (typeof Headers !== "undefined" && headers instanceof Headers) {
    const out = new Headers(headers);
    for (const [k, val] of headers.entries()) out.set(k, fix(fixVersion(k, val)));
    return out;
  }
  if (Array.isArray(headers)) {
    return headers.map(([k, val]) => [k, fix(fixVersion(k, val))]);
  }
  const out = {};
  for (const [k, val] of Object.entries(headers)) out[k] = fix(fixVersion(k, val));
  return out;
}
