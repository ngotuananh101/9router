import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { vi } from "vitest";

let dir, db, route, providers, connection;
const quotaToken = "account-secret-token";
const ctx = () => ({ params: Promise.resolve({ id: connection.id }) });
const put = (providerSpecificData) => route.PUT(new Request("http://localhost/api/providers/id", {
  method: "PUT", body: JSON.stringify({ providerSpecificData }),
}), ctx());

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "9router-agentrouter-connection-"));
  vi.stubEnv("DATA_DIR", dir);
  db = await import("@/lib/db/index.js");
  route = await import("@/app/api/providers/[id]/route.js");
  providers = await import("@/app/api/providers/route.js");
  connection = await db.createProviderConnection({ provider: "agentrouter", authType: "apikey", name: "Test", apiKey: "runtime-key" });
});
afterAll(() => {
  vi.unstubAllEnvs();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

it("writes quota credentials without exposing them in responses or export, and supports retain and clear", async () => {
  const saved = await put({ agentRouterUserId: " 42 ", agentRouterAccessToken: quotaToken, agentRouterHasAccessToken: false });
  expect(saved.status).toBe(200);
  const payload = await saved.json();
  expect(payload.connection.providerSpecificData).toMatchObject({ agentRouterUserId: "42", agentRouterHasAccessToken: true });
  const picker = await (await providers.GET(new Request("http://localhost/api/providers?include=models"))).json();
  expect(picker.liveModels).toEqual({});
  expect(picker.connections[0].providerSpecificData.agentRouterHasAccessToken).toBe(true);
  expect(JSON.stringify(picker)).not.toContain("runtime-key");
  for (const result of [payload, picker, await (await route.GET(null, ctx())).json(), await (await providers.GET()).json(), await db.exportDb()]) {
    expect(JSON.stringify(result)).not.toContain(quotaToken);
  }
  expect((await put({ agentRouterAccessToken: "   " })).ok).toBe(true);
  expect((await db.getProviderConnectionById(connection.id))).toMatchObject({ apiKey: "runtime-key", providerSpecificData: { agentRouterAccessToken: quotaToken } });
  expect((await put({ agentRouterAccessToken: null, agentRouterHasAccessToken: true })).ok).toBe(true);
  const cleared = await (await route.GET(null, ctx())).json();
  expect(cleared.connection.providerSpecificData.agentRouterHasAccessToken).toBe(false);
  expect((await db.getProviderConnectionById(connection.id)).providerSpecificData.agentRouterAccessToken).toBeUndefined();
});

it("saves a numeric quota divisor, retains it on partial edits and clears it for automatic conversion", async () => {
  const saved = await put({ agentRouterAccessToken: quotaToken, agentRouterUserId: "42", agentRouterQuotaPerUnit: " 250000.5 " });
  expect((await saved.json()).connection.providerSpecificData.agentRouterQuotaPerUnit).toBe(250000.5);
  await put({ agentRouterAccessToken: "" });
  const detail = await (await route.GET(null, ctx())).json();
  expect(detail.connection.providerSpecificData).toMatchObject({ agentRouterQuotaPerUnit: 250000.5, agentRouterHasAccessToken: true });
  expect(JSON.stringify(detail)).not.toContain(quotaToken);
  expect((await put({ agentRouterQuotaPerUnit: "" })).ok).toBe(true);
  const data = (await db.getProviderConnectionById(connection.id)).providerSpecificData;
  expect(data.agentRouterQuotaPerUnit).toBeUndefined();
  expect(data.agentRouterAccessToken).toBe(quotaToken);
});

it.each([[0], [-1], ["NaN"], ["1e999"], ["0x10"], [true], [[100]], [{}]])(
  "rejects invalid quota divisor %j",
  async (agentRouterQuotaPerUnit) => {
    expect((await put({ agentRouterQuotaPerUnit })).status).toBe(400);
  },
);

it("also validates quota credentials when creating a connection", async () => {
  const response = await providers.POST(new Request("http://localhost/api/providers", {
    method: "POST",
    body: JSON.stringify({ provider: "agentrouter", name: "Malformed quota", apiKey: "runtime-key", providerSpecificData: { agentRouterUserId: "0", agentRouterAccessToken: quotaToken } }),
  }));
  expect(response.status).toBe(400);
  expect(await db.getProviderConnections()).toHaveLength(1);
});

it("shares the saved catalog between connection detail and picker without sending credentials", async () => {
  const { saveProviderCatalog } = await import("@/lib/db/repos/connectionsRepo.js");
  const detail = await import("@/app/api/providers/[id]/models/route.js");
  const { buildModelGroups } = await import("@/shared/utils/selectableModels.js");
  const created = await db.createProviderConnection({ provider: "zed", authType: "apikey", name: "Cached", apiKey: "catalog-secret" });
  const account = await db.getProviderConnectionById(created.id);
  const models = [{ id: "only-live", name: "Only Live" }];
  expect(await saveProviderCatalog(account, { provider: "zed", models, syncedAt: Date.now() })).toBe(true);
  const result = await (await detail.GET(null, { params: Promise.resolve({ id: account.id }) })).json();
  const picker = await (await providers.GET(new Request("http://localhost/api/providers?include=models"))).json();
  expect(result.models).toEqual(models);
  expect(buildModelGroups(picker).zed.models.map(({ id }) => id)).toEqual(["only-live"]);
  expect(JSON.stringify([result, picker])).not.toContain("catalog-secret");
});

it.each([{ agentRouterUserId: "0" }, { agentRouterUserId: "42\r\nOther: bad" }, { agentRouterAccessToken: { invalid: true } }, { agentRouterAccessToken: "bad\nheader" }])("rejects malformed quota credentials", async (data) => {
  expect((await put(data)).status).toBe(400);
});
