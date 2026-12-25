import { describe, it, expect, afterEach, vi } from "vitest";

// The dashboard "Check" button probes a gateway with the same headers real
// requests carry. A codex_cli_only gateway also requires an engine
// fingerprint (`x-codex-*`), so the probe must include it too, otherwise the
// check reports the gateway's folded 403 as "API key unauthorized".
const originalFetch = global.fetch;

const CODEX_HEADERS = {
  originator: "codex_cli_rs",
  "User-Agent": "codex_cli_rs/0.167.1",
  version: "0.167.1",
};

async function loadRoute() {
  vi.resetModules();
  vi.doMock("next/server", () => ({
    NextResponse: {
      json(body, init = {}) {
        return new Response(JSON.stringify(body), {
          status: init.status || 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    },
  }));
  vi.doMock("@/dashboardGuard", () => ({ isLocalRequest: () => true }));
  const { POST } = await import("@/app/api/provider-nodes/validate/route.js");
  return POST;
}

function makeRequest(body) {
  return new Request("http://localhost:3000/api/provider-nodes/validate", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("provider-node validate: Codex engine fingerprint", () => {
  afterEach(() => {
    global.fetch = originalFetch;
    vi.doUnmock("next/server");
    vi.doUnmock("@/dashboardGuard");
    vi.resetModules();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("sends engine fingerprint headers on the /models probe when codexFingerprint is on", async () => {
    vi.stubEnv("CODEX_CLI_VERSION", "0.167.1");
    const POST = await loadRoute();
    global.fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ data: [] }) });

    await POST(makeRequest({
      baseUrl: "https://gw.example/v1",
      apiKey: "test-key",
      type: "openai-compatible",
      codexFingerprint: true,
      customHeaders: CODEX_HEADERS,
    }));

    const [url, options] = global.fetch.mock.calls[0];
    expect(url).toBe("https://gw.example/v1/models");
    expect(options.headers.originator).toBe("codex_cli_rs");
    expect(options.headers["User-Agent"]).toBe("codex_cli_rs/0.167.1");
    expect(options.headers.version).toBe("0.167.1");
    expect(options.headers["x-codex-installation-id"]).toBeTruthy();
    expect(options.headers["x-codex-window-id"]).toBeTruthy();
    expect(options.headers["x-codex-turn-metadata"]).toBeTruthy();
    expect(options.headers.session_id).toBeTruthy();
    expect(options.headers["session-id"]).toBeTruthy();
    expect(options.headers.conversation_id).toBeTruthy();
    expect(options.headers["thread-id"]).toBeTruthy();
    expect(options.headers["x-client-request-id"]).toBeTruthy();
  });

  it("sends engine fingerprint headers on the /responses fallback probe", async () => {
    vi.stubEnv("CODEX_CLI_VERSION", "0.167.1");
    const POST = await loadRoute();
    global.fetch = vi.fn().mockImplementation((url) => {
      if (url.includes("/models")) return Promise.resolve({ ok: false, status: 404 });
      if (url.includes("/responses")) return Promise.resolve({ ok: true, json: async () => ({}) });
      return Promise.reject(new Error("Unknown URL"));
    });

    await POST(makeRequest({
      baseUrl: "https://gw.example/v1",
      apiKey: "test-key",
      type: "openai-compatible",
      modelId: "gpt-6.3-astra",
      codexFingerprint: true,
      customHeaders: CODEX_HEADERS,
    }));

    const responsesCall = global.fetch.mock.calls.find(([url]) => url.includes("/responses"));
    expect(responsesCall).toBeTruthy();
    expect(responsesCall[1].headers["x-codex-window-id"]).toBeTruthy();
    expect(responsesCall[1].headers["x-codex-installation-id"]).toBeTruthy();
  });

  it("rewrites a stale stored Codex version to the live version on the probe", async () => {
    vi.stubEnv("CODEX_CLI_VERSION", "0.177.4");
    const POST = await loadRoute();
    global.fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ data: [] }) });

    await POST(makeRequest({
      baseUrl: "https://gw.example/v1",
      apiKey: "test-key",
      type: "openai-compatible",
      codexFingerprint: true,
      customHeaders: CODEX_HEADERS,
    }));

    const [, options] = global.fetch.mock.calls[0];
    expect(options.headers.originator).toBe("codex_cli_rs");
    expect(options.headers["User-Agent"]).toBe("codex_cli_rs/0.177.4");
    expect(options.headers.version).toBe("0.177.4");
    expect(options.headers["x-codex-window-id"]).toBeTruthy();
  });

  it("does not add Codex headers to the probe when the switch is off", async () => {
    const POST = await loadRoute();
    global.fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ data: [] }) });

    await POST(makeRequest({
      baseUrl: "https://gw.example/v1",
      apiKey: "test-key",
      type: "openai-compatible",
      codexFingerprint: false,
      customHeaders: CODEX_HEADERS,
    }));

    const [, options] = global.fetch.mock.calls[0];
    expect(options.headers.originator).toBeUndefined();
    expect(options.headers["User-Agent"]).toBeUndefined();
    expect(options.headers["x-codex-window-id"]).toBeUndefined();
  });
});
