import { beforeEach, expect, it, vi } from "vitest";
import { getUsageForProvider } from "open-sse/services/usage.js";
import { USAGE_APIKEY_PROVIDERS } from "@/shared/constants/providers";

const { directFetch } = vi.hoisted(() => ({ directFetch: vi.fn() }));
vi.mock("undici", async (importOriginal) => ({ ...await importOriginal(), fetch: directFetch }));
const connection = {
  provider: "agentrouter",
  apiKey: "runtime-key",
  providerSpecificData: { agentRouterUserId: "42", agentRouterAccessToken: "account-token" },
};
const ok = (data) => Response.json({ success: true, data });
const usage = () => getUsageForProvider(connection, { vercelRelayUrl: "https://relay.example/" });
beforeEach(() => directFetch.mockReset());

it("reads the correct account directly and converts quota using public metadata", async () => {
  directFetch.mockResolvedValueOnce(ok({ id: 42, quota: 500_000 }))
    .mockResolvedValueOnce(ok({ quota_per_unit: 500_000, quota_display_type: "USD" }));
  expect(USAGE_APIKEY_PROVIDERS).toContain("agentrouter");
  expect(await usage()).toEqual({ quotas: { Balance: { total: 1, currency: "USD", isCreditBalance: true } } });
  expect(directFetch.mock.calls.map(([url]) => url)).toEqual(["https://agentrouter.org/api/user/self", "https://agentrouter.org/api/status"]);
  expect(directFetch.mock.calls[0][1]).toMatchObject({ redirect: "error", headers: { Authorization: "Bearer account-token", "New-Api-User": "42" } });
  expect(directFetch.mock.calls[1][1].headers).toBeUndefined();
});

it.each([0, 500_000])("returns %d raw quota units without valid metadata", async (quota) => {
  directFetch.mockResolvedValueOnce(ok({ quota })).mockResolvedValueOnce(ok({ quota_per_unit: 500_000 }));
  expect(await usage()).toEqual({ quotas: { Balance: { total: quota, currency: "quota units", isCreditBalance: true } } });
});

it.each([
  () => ok({ id: 41, quota: 10 }),
  () => ok({ id: 42, quota: "10" }),
  () => ok({ id: 42 }),
  () => new Response("account-token", { status: 401 }),
  () => Response.redirect("https://relay.example/"),
])("rejects an invalid balance without exposing secrets", async (response) => {
  directFetch.mockResolvedValueOnce(response());
  const result = await usage();
  expect(result).toEqual({ message: "AgentRouter balance is temporarily unavailable." });
  expect(directFetch).toHaveBeenCalledTimes(1);
});

it("does not send an upstream request without balance credentials", async () => {
  const result = await getUsageForProvider({ ...connection, providerSpecificData: {} });
  expect(result).toEqual({ message: "Configure the New API / One API user ID and access token in Edit Connection." });
  expect(directFetch).not.toHaveBeenCalled();
});
