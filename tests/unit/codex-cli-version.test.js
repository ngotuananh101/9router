import { describe, it, expect, afterEach, vi } from "vitest";
import http from "node:http";

// One module instance per test: the version cache is module state.
async function load() {
  vi.resetModules();
  return import("../../open-sse/utils/codexCliVersion.js");
}

const okResponse = (version) => ({ ok: true, json: async () => ({ version }) });

describe("codexCliVersion", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("falls back to a real semver version before any lookup", async () => {
    const mod = await load();
    expect(mod.getCodexCliVersion()).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it("never drops below the floor registered by shared.js", async () => {
    const { CODEX_CLI_VERSION, getCodexFingerprintDefaults } = await import(
      "../../open-sse/providers/shared.js"
    );
    const mod = await load();
    mod.setCodexCliFallback(CODEX_CLI_VERSION);

    expect(mod.getCodexCliVersion()).toBe(CODEX_CLI_VERSION);
    expect(getCodexFingerprintDefaults().customHeaders.version).toBe(
      mod.getCodexCliVersion(),
    );

    const fetchImpl = vi.fn().mockResolvedValue(okResponse("0.1.0"));
    await mod.ensureCodexCliVersion(fetchImpl);
    expect(mod.getCodexCliVersion()).toBe(CODEX_CLI_VERSION);
  });

  it("uses the npm latest version when it is newer", async () => {
    const mod = await load();
    const fetchImpl = vi.fn().mockResolvedValue(okResponse("9.9.9"));
    await mod.ensureCodexCliVersion(fetchImpl);
    expect(mod.getCodexCliVersion()).toBe("9.9.9");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("keeps the fallback when the lookup fails", async () => {
    const mod = await load();
    const before = mod.getCodexCliVersion();
    await mod.ensureCodexCliVersion(vi.fn().mockRejectedValue(new Error("offline")));
    expect(mod.getCodexCliVersion()).toBe(before);
  });

  it("ignores a non-semver version from the registry", async () => {
    const mod = await load();
    const before = mod.getCodexCliVersion();
    await mod.ensureCodexCliVersion(
      vi.fn().mockResolvedValue(okResponse("0.178.0-alpha.6")),
    );
    expect(mod.getCodexCliVersion()).toBe(before);
  });

  it("honours a pinned CODEX_CLI_VERSION and skips the lookup", async () => {
    vi.stubEnv("CODEX_CLI_VERSION", "0.42.0");
    const mod = await load();
    const fetchImpl = vi.fn();
    await mod.ensureCodexCliVersion(fetchImpl);
    expect(mod.getCodexCliVersion()).toBe("0.42.0");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("rewrites only the codex User-Agent token and the version header", async () => {
    const mod = await load();
    await mod.ensureCodexCliVersion(vi.fn().mockResolvedValue(okResponse("9.9.9")));

    const out = mod.applyCodexCliVersion({
      "User-Agent": "codex_cli_rs/0.177.1",
      version: "0.177.1",
      originator: "codex_cli_rs",
      "X-Other": "codex_cli_rs/0.177.1",
    });

    expect(out["User-Agent"]).toBe("codex_cli_rs/9.9.9");
    expect(out.version).toBe("9.9.9");
    expect(out.originator).toBe("codex_cli_rs");
    expect(out["X-Other"]).toBe("codex_cli_rs/0.177.1");
  });

  it("leaves non-version `version` values alone", async () => {
    const mod = await load();
    await mod.ensureCodexCliVersion(vi.fn().mockResolvedValue(okResponse("9.9.9")));
    const out = mod.applyCodexCliVersion({ version: "responses_websockets=2026-02-06" });
    expect(out.version).toBe("responses_websockets=2026-02-06");
  });

  it("handles Headers and array header shapes", async () => {
    const mod = await load();
    await mod.ensureCodexCliVersion(vi.fn().mockResolvedValue(okResponse("9.9.9")));

    const asHeaders = mod.applyCodexCliVersion(
      new Headers({ "User-Agent": "codex_cli_rs/0.177.1", version: "0.177.1" }),
    );
    expect(asHeaders.get("User-Agent")).toBe("codex_cli_rs/9.9.9");
    expect(asHeaders.get("version")).toBe("9.9.9");

    const asArray = mod.applyCodexCliVersion([["version", "0.177.1"]]);
    expect(asArray[0][1]).toBe("9.9.9");
  });
});

describe("proxyAwareFetch rewrites a stale stored Codex preset", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  function listenOnce(handler) {
    return new Promise((resolve) => {
      const server = http.createServer(handler);
      server.listen(0, "127.0.0.1", () => resolve(server));
    });
  }

  it("does not use a trace header to select a CLI or rewrite an unrelated version", async () => {
    vi.stubEnv("CODEX_CLI_VERSION", "9.9.9");
    vi.stubEnv("CLAUDE_CLI_VERSION", "8.8.8");
    vi.resetModules();
    const server = await listenOnce((req, res) => res.end(JSON.stringify(req.headers)));
    try {
      const { proxyAwareFetch } = await import("../../open-sse/utils/proxyFetch.js");
      const trace = "codex_cli_rs/0.167.1 claude-cli/2.1.0";
      const response = await proxyAwareFetch(`http://127.0.0.1:${server.address().port}/`, {
        headers: { "User-Agent": "test-app", "X-Trace": trace, Version: "1.0.0" },
      });
      expect(await response.json()).toMatchObject({ "x-trace": trace, version: "1.0.0" });
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  });

  it("sends the live version, not the 0.167.1 stored in an old node", async () => {
    vi.stubEnv("CODEX_CLI_VERSION", "0.177.4");
    vi.resetModules();
    const server = await listenOnce((req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ headers: req.headers }));
    });
    try {
      const { port } = server.address();
      const { proxyAwareFetch } = await import("../../open-sse/utils/proxyFetch.js");
      const response = await proxyAwareFetch(
        `http://127.0.0.1:${port}/v1/responses`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            originator: "codex_cli_rs",
            "User-Agent": "codex_cli_rs/0.167.1",
            version: "0.167.1",
          },
          body: "{}",
        },
        null,
      );
      const echoed = (await response.json()).headers;
      expect(echoed["user-agent"]).toBe("codex_cli_rs/0.177.4");
      expect(echoed.version).toBe("0.177.4");
      expect(echoed.originator).toBe("codex_cli_rs");
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
