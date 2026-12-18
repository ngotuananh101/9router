import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";

const { getProviderConnections } = vi.hoisted(() => ({ getProviderConnections: vi.fn() }));
vi.mock("@/lib/db/repos/connectionsRepo.js", () => ({ getProviderConnections }));
const accounts = ["inference-a", "inference-b"].map((apiKey) => ({ provider: "agentrouter", apiKey, isActive: true }));
const catalog = (...ids) => Response.json({ data: ids.map((id) => ({ id })) });
let dir, route, availability, aliases, disabled, repo;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "9router-agentrouter-sync-"));
  vi.stubEnv("DATA_DIR", dir);
  route = await import("@/app/api/providers/agentrouter/sync-models/route.js");
  repo = await import("@/lib/db/repos/agentrouterCatalogRepo.js");
  availability = await import("@/sse/services/modelAvailability.js");
  aliases = await import("@/lib/db/repos/aliasRepo.js");
  disabled = await import("@/lib/disabledModelsDb.js");
});
beforeEach(() => {
  getProviderConnections.mockReturnValue(accounts);
  vi.stubGlobal("fetch", vi.fn());
});
afterAll(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

it("merges active account catalogs and keeps manual disable separate on reappearance", async () => {
  await aliases.addCustomModel({ providerAlias: "agentrouter", id: "d" });
  await aliases.setModelAlias("old-agent-model", "agentrouter/e");
  await disabled.disableModels("agentrouter", ["b"]);
  fetch.mockResolvedValueOnce(catalog("a", "b")).mockResolvedValueOnce(catalog("b", "c"));
  const response = await route.POST();
  expect(response.status).toBe(200);
  const snapshot = await response.json();
  expect(snapshot.models.map(({ id }) => id)).toEqual(["a", "b", "c"]);
  expect(snapshot.unavailableIds).toEqual(expect.arrayContaining(["d", "e"]));
  expect(getProviderConnections).toHaveBeenCalledWith({ provider: "agentrouter", isActive: true });
  for (const [i, [url, init]] of fetch.mock.calls.entries()) {
    expect(url).toBe("https://agentrouter.org/v1/models");
    expect(init).toMatchObject({ cache: "no-store", redirect: "error", headers: { Authorization: `Bearer ${accounts[i].apiKey}` } });
    expect(init.signal).toBeInstanceOf(AbortSignal);
  }
  expect(await (await route.GET()).json()).toEqual(snapshot);
  expect(fetch).toHaveBeenCalledTimes(2);
  const fetchMock = fetch;
  const dashboard = await import("@/app/api/models/route.js");
  const publicList = await import("@/app/api/v1/models/route.js");
  vi.stubGlobal("fetch", fetchMock);
  const dashboardIds = (await (await dashboard.GET()).json()).models.map(({ fullModel }) => fullModel);
  const publicIds = (await publicList.buildModelsList(["llm"], { skipDynamicFetch: true })).map(({ id }) => id);
  for (const ids of [dashboardIds, publicIds]) {
    expect(ids).toContain("agentrouter/a");
    expect(ids).not.toContain("agentrouter/b");
    expect(ids).not.toContain("agentrouter/d");
    expect(ids).not.toContain("agentrouter/e");
  }
  expect(fetch.mock.calls.filter(([url]) => String(url).startsWith("https://agentrouter.org/"))).toHaveLength(2);
  const blocked = await availability.enforceModelAvailability("agentrouter", "d[1m]");
  expect(blocked.status).toBe(403);
  expect(await blocked.json()).toMatchObject({ error: { code: "model_disabled" } });
  fetch.mockResolvedValueOnce(catalog("b", "d")).mockResolvedValueOnce(catalog("a"));
  expect((await route.POST()).status).toBe(200);
  expect(await availability.enforceModelAvailability("agentrouter", "d")).toBeNull();
  expect((await availability.enforceModelAvailability("agentrouter", "b")).status).toBe(403);
  expect((await availability.enforceModelAvailability("agentrouter", "c")).status).toBe(403);
});

it.each(["401", "timeout", "redirect", "invalid JSON", "invalid schema", "missing key", "no connection", "empty union"])("preserves the last good snapshot on %s", async (failure) => {
  const lastGood = await repo.saveAgentRouterCatalog([{ id: "last-good", name: "Last good" }]);
  fetch.mockResolvedValueOnce(failure === "empty union" ? catalog() : catalog("not-committed"));
  switch (failure) {
    case "401": fetch.mockResolvedValueOnce(new Response("inference-b", { status: 401 })); break;
    case "timeout": fetch.mockRejectedValueOnce(new DOMException("Timed out", "TimeoutError")); break;
    case "redirect": fetch.mockResolvedValueOnce(Response.redirect("https://example.com/")); break;
    case "invalid JSON": fetch.mockResolvedValueOnce(new Response("not json")); break;
    case "invalid schema": fetch.mockResolvedValueOnce(Response.json({ data: [{ id: " " }] })); break;
    case "missing key": getProviderConnections.mockReturnValue([accounts[0], {}]); break;
    case "no connection": getProviderConnections.mockReturnValue([]); break;
    case "empty union": fetch.mockResolvedValueOnce(catalog()); break;
  }
  const response = await route.POST();
  expect(response.ok).toBe(false);
  expect(await response.text()).not.toContain("inference-b");
  expect(await repo.getAgentRouterCatalog()).toEqual(lastGood);
});
