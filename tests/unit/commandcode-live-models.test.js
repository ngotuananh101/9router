// Route-level acceptance for CommandCode live-model discovery:
//   GET /api/providers/[connectionId]/models  →  vendor catalog  →  UI rows
// The catalog URL is public, but the route still requires a seeded connection.
// Self-isolating: DATA_DIR points at a temp dir so seeding never touches ~/.9router.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";

const CATALOG_URL = "https://api.commandcode.ai/provider/v1/models?view=client";

const stub = vi.hoisted(() => ({ mode: "ok", calls: [] }));

stub.catalog = {
  catalogVersion: "catalog-abc123",
  object: "list",
  refreshAfterSeconds: 900,
  data: [
    {
      id: "claude-sonnet-5-5",
      name: "Claude Sonnet 5.5",
      context_length: 1000000,
      inputModalities: ["text", "image"],
      reasoningEfforts: ["low", "medium", "high"],
      display: { label: "Claude Sonnet 5.5", description: "best combo of speed & intelligence" },
    },
    {
      id: "deepseek/deepseek-v4.1-flash-fast",
      name: "DeepSeek V4.1 Flash Fast",
      context_length: 1000000,
      maxOutputTokens: 262144,
      inputModalities: ["text"],
      reasoningEfforts: null,
      display: { label: "DeepSeek V4.1 Flash Fast (latest)", description: "High throughput V4.1 Flash" },
    },
    {
      id: "stealth/glyph-cluster:free",
      hidden: true,
      context_length: 256000,
      inputModalities: ["text"],
      reasoningEfforts: ["high"],
      display: { label: "Glyph Cluster" },
    },
  ],
};

// Import the route only after pointing the database at an isolated fixture.
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-commandcode-live-"));
let GET, POST, createProviderConnection, deleteProviderConnectionsByProvider;
beforeAll(async () => {
  vi.stubEnv("DATA_DIR", tempDir);
  vi.stubGlobal("_dbAdapter", undefined);
  vi.stubGlobal("__routerCatalogPool", undefined);
  vi.resetModules();
  ({ GET, POST } = await import("@/app/api/providers/[id]/models/route.js"));
  ({ createProviderConnection, deleteProviderConnectionsByProvider } = await import("@/lib/db/repos/connectionsRepo.js"));
});

beforeEach(() => {
  stub.mode = "ok";
  stub.calls.length = 0;
  // Install AFTER the route import: open-sse/utils/proxyFetch.js assigns
  // globalThis.fetch at import time, so a stub installed before would be replaced.
  vi.stubGlobal("fetch", async (url, options) => {
    const href = String(url);
    stub.calls.push({ url: href, headers: options?.headers || {} });
    if (href !== CATALOG_URL) return new Response("unexpected url", { status: 404 });
    if (stub.mode === "error") return new Response("boom", { status: 500 });
    return Response.json(stub.catalog);
  });
});

afterEach(async () => {
  await deleteProviderConnectionsByProvider("commandcode");
  globalThis.__routerCatalogPool.retryAfter.clear();
});

afterAll(() => {
  globalThis._dbAdapter?.instance?.close?.();
  fs.rmSync(tempDir, { recursive: true, force: true });
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

async function seedCommandCode(n) {
  return createProviderConnection({
    provider: "commandcode",
    authType: "apikey",
    name: `commandcode-live-${n}-${Date.now()}`,
    apiKey: `user_live_${n}_${Date.now()}`,
    testStatus: "active",
  });
}

async function getModels(connectionId, refresh = false) {
  const req = new Request(`http://localhost/api/providers/${connectionId}/models`, { method: refresh ? "POST" : "GET" });
  return (refresh ? POST : GET)(req, { params: Promise.resolve({ id: connectionId }) });
}

describe("CommandCode catalog — live models reach the dashboard", () => {
  it("returns the vendor catalog with display copy and capability flags", async () => {
    const conn = await seedCommandCode("m1");
    const res = await getModels(conn.id);
    expect(res.status).toBe(200);

    const data = await res.json();
    expect(data.models.map((m) => m.id).sort()).toEqual([
      "claude-sonnet-5-5",
      "deepseek/deepseek-v4.1-flash-fast",
    ]);

    const sonnet = data.models.find((m) => m.id === "claude-sonnet-5-5");
    expect(sonnet.name).toBe("Claude Sonnet 5.5");
    expect(sonnet.description).toBe("best combo of speed & intelligence");
    expect(sonnet.contextLength).toBe(1000000);
    expect(sonnet.isVL).toBe(true);
    expect(sonnet.isReasoning).toBe(true);

    const flash = data.models.find((m) => m.id === "deepseek/deepseek-v4.1-flash-fast");
    expect(flash.name).toBe("DeepSeek V4.1 Flash Fast (latest)");
    expect(flash.maxOutputTokens).toBe(262144);
    expect(flash.isVL).toBe(false);
    expect(flash.isReasoning).toBe(false);
  });

  it("drops hidden aliases the vendor CLI keeps out of its picker", async () => {
    const conn = await seedCommandCode("m2");
    const data = await (await getModels(conn.id)).json();
    expect(data.models.some((m) => m.id === "stealth/glyph-cluster:free")).toBe(false);
  });

  it("identifies as the CommandCode CLI and never leaks the connection key", async () => {
    const conn = await seedCommandCode("m3");
    const res = await getModels(conn.id);
    const data = await res.json();

    expect(stub.calls).toHaveLength(1);
    expect(stub.calls[0].url).toBe(CATALOG_URL);
    expect(stub.calls[0].headers["x-command-code-version"]).toBeTruthy();
    expect(stub.calls[0].headers["x-cli-surface"]).toBe("cli");

    expect(JSON.stringify(data)).not.toContain(conn.apiKey);
    expect(JSON.stringify(data)).not.toContain("user_live");
  });
});

describe("CommandCode catalog — failure handling", () => {
  it("falls back to static models when the first refresh fails", async () => {
    stub.mode = "error";
    const conn = await seedCommandCode("e1");
    const res = await getModels(conn.id, true);
    // The resolver falls back to the static catalog rather than failing the request.
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.warning).toMatch(/no live models/i);
    expect(data.models.length).toBeGreaterThan(0);
  });

  it("serves cached models during an outage and warns on an explicit refresh", async () => {
    const conn = await seedCommandCode("cached");
    const first = await (await getModels(conn.id)).json();
    expect(first.models.length).toBeGreaterThan(0);
    stub.mode = "error";
    const cached = await (await getModels(conn.id)).json();
    expect(cached.models).toEqual(first.models);
    expect(stub.calls).toHaveLength(1);
    const refreshed = await (await getModels(conn.id, true)).json();
    expect(stub.calls).toHaveLength(2);
    expect(refreshed.models).toEqual(first.models);
    expect(refreshed.warning).toMatch(/last saved list/i);
  });

  it("404s for an unknown connection", async () => {
    const res = await getModels("00000000-0000-0000-0000-000000000000");
    expect(res.status).toBe(404);
  });
});

describe("GET /v1/models — the gateway advertises the live catalog", () => {
  it("replaces the static registry list for the cmc alias", async () => {
    const conn = await seedCommandCode("gateway");
    await getModels(conn.id, true);
    const { buildModelsList } = await import("@/app/api/v1/models/route.js");
    const ids = (await buildModelsList(["llm"])).map((m) => m.id);
    expect(ids).toContain("cmc/claude-sonnet-5-5");
    expect(ids).toContain("cmc/deepseek/deepseek-v4.1-flash-fast");
    expect(ids).not.toContain("cmc/stealth/glyph-cluster:free");
  });
});
