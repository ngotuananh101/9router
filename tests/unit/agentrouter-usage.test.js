import { beforeEach, expect, it, vi } from "vitest";
import { getUsageForProvider } from "open-sse/services/usage.js";
import { USAGE_APIKEY_PROVIDERS } from "@/shared/constants/providers";
import { formatCreditBalance, parseQuotaData } from "@/app/(dashboard)/dashboard/usage/components/ProviderLimits/utils.js";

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
  expect(await usage()).toEqual({ quotas: { Balance: { total: 1, currency: "USD", quotaUnits: 500_000, isCreditBalance: true } } });
  expect(directFetch.mock.calls.map(([url]) => url)).toEqual(["https://agentrouter.org/api/user/self", "https://agentrouter.org/api/status"]);
  expect(directFetch.mock.calls[0][1]).toMatchObject({ redirect: "error", headers: { Authorization: "Bearer account-token", "New-Api-User": "42" } });
  expect(directFetch.mock.calls[1][1].headers).toBeUndefined();
});

it.each([
  [625_000, 250_000, 2.5, "2.50"],
  [0, 250_000, 0, "0.00"],
  [1, 500_000, 0.000002, "0.000002"],
])("shows %d units alongside USD using the connection divisor without fetching status", async (quota, divisor, total, amount) => {
  directFetch.mockResolvedValueOnce(ok({ quota }));
  const result = await getUsageForProvider({
    ...connection,
    providerSpecificData: { ...connection.providerSpecificData, agentRouterQuotaPerUnit: divisor },
  });
  expect(result).toEqual({ quotas: { Balance: { total, currency: "USD", quotaUnits: quota, isCreditBalance: true } } });
  expect(directFetch).toHaveBeenCalledTimes(1);
  const [row] = parseQuotaData("agentrouter", result);
  expect(row.quotaUnits).toBe(quota);
  expect(formatCreditBalance(row)).toBe(`${quota.toLocaleString()} quota units · ${amount} USD`);
});

it("keeps automatic CNY conversion alongside the original units", async () => {
  directFetch.mockResolvedValueOnce(ok({ quota: 750_000 }))
    .mockResolvedValueOnce(ok({ quota_per_unit: 500_000, quota_display_type: "CNY", usd_exchange_rate: 7 }));
  const [row] = parseQuotaData("agentrouter", await usage());
  expect(row).toMatchObject({ quotaUnits: 750_000, total: 10.5, currency: "CNY" });
  expect(formatCreditBalance(row)).toBe(`${(750_000).toLocaleString()} quota units · 10.50 CNY`);
});

it.each([0, 500_000])("returns %d raw quota units without valid metadata", async (quota) => {
  directFetch.mockResolvedValueOnce(ok({ quota })).mockResolvedValueOnce(ok({ quota_per_unit: 500_000 }));
  const result = await usage();
  expect(result).toEqual({ quotas: { Balance: { total: quota, currency: "quota units", isCreditBalance: true } } });
  expect(formatCreditBalance(parseQuotaData("agentrouter", result)[0])).toBe(`${quota.toLocaleString()} quota units`);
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
