// Stable transport snapshots for default executors. Check host- and request-
// specific fields against their source before replacing them with placeholders.
import pkg from "../../package.json";
import { describe, it, expect } from "vitest";
import { PROVIDERS } from "../../open-sse/config/providers.js";
import { DefaultExecutor } from "../../open-sse/executors/default.js";

// Fixed (deterministic) sample credentials — do NOT use Date.now/random.
const API_KEY_CRED = { apiKey: "sk-test-APIKEY", providerSpecificData: {} };
const OAUTH_CRED = { accessToken: "tok-test-ACCESS", providerSpecificData: {} };
const SPECIAL_CRED = {
  apiKey: "sk-test-APIKEY",
  accessToken: "tok-test-ACCESS",
  providerSpecificData: { accountId: "ACC123", region: "sgp", baseUrl: "https://custom.example.com/v1", orgId: "ORG9" },
};

// Providers that need their own executor (buildUrl/buildHeaders not in DefaultExecutor) → skipped in this golden.
// They are locked separately in the 11-provider edge tests / dedicated unit tests.
const SPECIALIZED = new Set([
  "antigravity", "azure", "gemini-cli", "github", "iflow", "qoder", "kiro",
  "codex", "cursor", "vertex", "vertex-partner", "opencode",
  "opencode-go", "grok-web", "perplexity-web", "ollama-local", "commandcode",
  "xiaomi-tokenplan", "mimo-free",
]);

// Per-process / per-request values: kimi's random device name, minimax's session UUID.
const VOLATILE_HEADERS = new Set(["x-msh-device-name", "x-mavis-session-id"]);

// Sanitize headers: strip tokens + dynamic time fields (kimi X-Msh-Device-Id) so snapshots stay stable.
function sanitize(headers) {
  if (typeof headers === "string") return headers;
  const out = {};
  const values = {
    "X-CLIENT-VERSION": [pkg.version, "<APP_VERSION>"],
    "X-CORE-VERSION": [pkg.version, "<APP_VERSION>"],
    "X-Msh-Version": [pkg.version, "<APP_VERSION>"],
    "X-PLATFORM": [process.platform, "<PLATFORM>"],
    "X-PLATFORM-VERSION": [process.version, "<NODE_VERSION>"],
    "X-Mavis-Timezone-Offset": [String(-new Date().getTimezoneOffset() * 60), "<OFFSET_SECONDS>"],
  };
  if (headers["X-Conversation-ID"]) {
    const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
    const requestId = headers["X-Request-ID"];
    expect(requestId).toMatch(uuid);
    expect(headers["X-Conversation-ID"]).toMatch(uuid);
    expect(headers["X-Conversation-ID"]).not.toBe(requestId);
    values["X-Conversation-ID"] = [headers["X-Conversation-ID"], "<CONVERSATION_ID>"];
    for (const name of ["X-Request-ID", "X-Conversation-Message-ID", "X-Conversation-Request-ID"]) {
      values[name] = [requestId, "<REQUEST_ID>"];
    }
  }
  for (const [k, v] of Object.entries(headers)) {
    if (Object.hasOwn(values, k)) {
      expect(v).toBe(values[k][0]);
      out[k] = values[k][1];
      continue;
    }
    if (k === "X-Msh-Device-Model") {
      expect(v).toMatch(new RegExp(`^.+ ${process.arch}$`));
      out[k] = "<OS_ARCH>";
      continue;
    }
    if (VOLATILE_HEADERS.has(k.toLowerCase())) { out[k] = "<VOLATILE>"; continue; }
    out[k] = typeof v === "string"
      ? v.replace(`9Router/${pkg.version}`, "9Router/<APP_VERSION>")
          .replace(/Bearer .+/, "Bearer <TOK>")
          .replace(/sk-test-APIKEY|tok-test-ACCESS/g, "<CRED>")
          .replace(/kimi-\d{10,}/g, "kimi-<TS>")
      : v;
  }
  return out;
}

const providerIds = Object.keys(PROVIDERS).filter((p) => !SPECIALIZED.has(p)).sort();

describe("GOLDEN buildUrl (default executor providers)", () => {
  for (const pid of providerIds) {
    it(`${pid} → url (stream + non-stream)`, () => {
      const ex = new DefaultExecutor(pid);
      const cred = PROVIDERS[pid].noAuth ? {} : SPECIAL_CRED;
      const model = "test-model";
      const snap = {
        stream: safe(() => ex.buildUrl(model, true, 0, cred)),
        nonStream: safe(() => ex.buildUrl(model, false, 0, cred)),
      };
      expect(snap).toMatchSnapshot();
    });
  }
});

describe("GOLDEN buildHeaders (default executor providers)", () => {
  for (const pid of providerIds) {
    it(`${pid} → headers (apiKey / oauth)`, () => {
      const ex = new DefaultExecutor(pid);
      const snap = {
        apiKey: sanitize(safe(() => ex.buildHeaders(PROVIDERS[pid].noAuth ? {} : API_KEY_CRED, true))),
        oauth: sanitize(safe(() => ex.buildHeaders(PROVIDERS[pid].noAuth ? {} : OAUTH_CRED, true))),
        nonStream: sanitize(safe(() => ex.buildHeaders(PROVIDERS[pid].noAuth ? {} : API_KEY_CRED, false))),
      };
      expect(snap).toMatchSnapshot();
    });
  }
});

function safe(fn) {
  try { return fn(); } catch (e) { return `THROW: ${e.message}`; }
}
