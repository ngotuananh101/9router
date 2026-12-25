import { describe, it, expect, afterEach, beforeAll, afterAll, vi } from "vitest";
import http from "node:http";

// Gateways that only accept official Codex clients (e.g. codex_cli_only) check
// three factors AND: paired identity (UA first segment == originator), a
// parseable Codex version inside the allowed range, and an engine fingerprint
// header (at least one `x-codex-*`). Every refusal is folded into the same
// Chinese 403 payload, so a request failing any factor looks identical.
//
// This loopback server reproduces that gate offline so the wire path
// (DefaultExecutor -> proxyAwareFetch) can be exercised without a real
// upstream or credentials.
const GATE_403_BODY = JSON.stringify({
  error: {
    code: "client_not_allowed",
    message: "本站 OpenAI 模型仅支持最新官方交互式编程客户端使用，请升级客户端至最新版本后重试",
    type: "permission_error",
  },
});

const MIN_VERSION = "0.150.0";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const ENV_KEYS = ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy"];
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

beforeAll(() => {
  for (const k of ENV_KEYS) process.env[k] = undefined;
  process.env.NO_PROXY = "*";
});

afterAll(() => {
  Object.assign(process.env, savedEnv);
});

function compareVersions(a, b) {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

function codexOfficialGate(handler) {
  return (req, res) => {
    req.resume();
    req.on("end", () => {
      const headers = req.headers;
      const userAgent = headers["user-agent"] || "";
      const originator = headers.originator || "";
      const versionMatch = /^codex_cli_rs\/(\d+\.\d+\.\d+)/.exec(userAgent);
      const identityOk =
        userAgent.startsWith("codex_cli_rs/") &&
        originator === "codex_cli_rs" &&
        userAgent.slice(0, userAgent.indexOf("/")) === originator;
      const versionOk = !!versionMatch && compareVersions(versionMatch[1], MIN_VERSION) >= 0;
      const engineOk = Object.keys(headers).some((name) => name.toLowerCase().startsWith("x-codex-"));
      if (!identityOk || !versionOk || !engineOk) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(GATE_403_BODY);
        return;
      }
      handler?.(headers);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, headers }));
    });
  };
}

function listen(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

async function loadExecutor() {
  vi.stubEnv("CODEX_CLI_VERSION", "0.177.4");
  vi.resetModules();
  const mod = await import("../../open-sse/executors/default.js");
  return mod.DefaultExecutor || mod.default;
}

function codexCredentials(baseUrl, overrides = {}) {
  return {
    apiKey: "test-key",
    providerSpecificData: {
      baseUrl: `${baseUrl}/v1`,
      apiType: "responses",
      codexFingerprint: true,
      customHeaders: {
        originator: "codex_cli_rs",
        "User-Agent": "codex_cli_rs/0.167.1",
        version: "0.167.1",
      },
      ...overrides,
    },
  };
}

async function sendOne(executor, credentials) {
  return executor.execute({
    model: "gpt-6.3-astra",
    body: { model: "gpt-6.3-astra", input: "hi" },
    stream: false,
    credentials,
  });
}

describe("Send as Codex against a three-factor codex_cli_only gateway", () => {
  let server;
  afterEach(async () => {
    if (server) await close(server);
    server = null;
    vi.unstubAllEnvs();
    vi.resetModules();
    vi.restoreAllMocks();
  });

  it("adds engine fingerprint headers to an existing node that stored only the 3 identity headers", async () => {
    server = await listen(codexOfficialGate());
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const DefaultExecutor = await loadExecutor();
    const executor = new DefaultExecutor("openai-compatible-responses-legacy-node");

    const result = await sendOne(executor, codexCredentials(baseUrl));

    expect(result.response.status).toBe(200);
    const echoed = result.response.json ? await result.response.json() : result.transformedBody;
    const headers = echoed.headers;
    expect(headers.originator).toBe("codex_cli_rs");
    expect(headers["user-agent"]).toBe("codex_cli_rs/0.177.4");
    expect(headers.version).toBe("0.177.4");
    expect(headers["x-codex-window-id"]).toMatch(/\S+/);
    expect(headers["x-codex-installation-id"]).toMatch(UUID_RE);
    expect(headers["x-client-request-id"]).toMatch(UUID_RE);
    expect(headers.session_id).toMatch(UUID_RE);
    expect(headers["thread-id"]).toBe(headers.session_id);
    expect(headers["x-codex-window-id"]).toBe(`${headers["thread-id"]}:0`);
    expect(headers["x-codex-turn-metadata"]).toMatch(/\S+/);
    const metadata = JSON.parse(headers["x-codex-turn-metadata"]);
    expect(metadata).toMatchObject({
      installation_id: headers["x-codex-installation-id"],
      session_id: headers.session_id,
      thread_id: headers["thread-id"],
      window_id: headers["x-codex-window-id"],
    });
    expect(metadata.turn_id).toMatch(UUID_RE);
    expect(typeof metadata.turn_started_at_unix_ms).toBe("number");
  });

  it("sends the full fingerprint when the switch is on but stored custom headers are empty", async () => {
    server = await listen(codexOfficialGate());
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const DefaultExecutor = await loadExecutor();
    const executor = new DefaultExecutor("openai-compatible-responses-empty-node");

    const result = await sendOne(executor, codexCredentials(baseUrl, { customHeaders: {} }));

    expect(result.response.status).toBe(200);
    const echoed = (await result.response.json()).headers;
    expect(echoed.originator).toBe("codex_cli_rs");
    expect(echoed["user-agent"]).toBe("codex_cli_rs/0.177.4");
    expect(echoed.version).toBe("0.177.4");
    expect(echoed["x-codex-installation-id"]).toMatch(UUID_RE);
    expect(echoed["x-codex-window-id"]).toBeTruthy();
  });

  it("keeps a stable installation id per connection and fresh session ids per request", async () => {
    server = await listen(codexOfficialGate());
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const DefaultExecutor = await loadExecutor();
    const executor = new DefaultExecutor("openai-compatible-responses-stable-node");
    const credentials = codexCredentials(baseUrl, {
      customHeaders: {
        originator: "codex_cli_rs",
        "User-Agent": "codex_cli_rs/0.177.4",
        version: "0.177.4",
        "X-Trace": "keep-me",
      },
    });
    credentials.connectionId = "conn-a";

    const first = await sendOne(executor, credentials);
    const second = await sendOne(executor, credentials);
    const other = await sendOne(executor, { ...credentials, connectionId: "conn-b" });

    expect(first.response.status).toBe(200);
    const h1 = (await first.response.json()).headers;
    const h2 = (await second.response.json()).headers;
    const h3 = (await other.response.json()).headers;

    expect(h1["x-trace"]).toBe("keep-me");
    expect(h2["x-codex-installation-id"]).toBe(h1["x-codex-installation-id"]);
    expect(h3["x-codex-installation-id"]).not.toBe(h1["x-codex-installation-id"]);
    expect(h2.session_id).not.toBe(h1.session_id);
    expect(h2["x-client-request-id"]).not.toBe(h1["x-client-request-id"]);
    expect(h2["x-codex-window-id"]).not.toBe(h1["x-codex-window-id"]);
  });

  it("sends no Codex headers at all when the switch is off", async () => {
    server = await listen(codexOfficialGate());
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const DefaultExecutor = await loadExecutor();
    const executor = new DefaultExecutor("openai-compatible-responses-switch-off");

    const result = await sendOne(executor, codexCredentials(baseUrl, { codexFingerprint: false }));

    expect(result.response.status).toBe(403);
    const headers = result.headers;
    expect(headers.originator).toBeUndefined();
    expect(headers["User-Agent"]).toBeUndefined();
    expect(headers.version).toBeUndefined();
    expect(Object.keys(headers).some((name) => name.toLowerCase().startsWith("x-codex-"))).toBe(false);
  });
});
