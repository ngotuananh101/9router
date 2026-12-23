import { fetch } from "undici";

const ORIGIN = "https://agentrouter.org";
const UNAVAILABLE = { message: "AgentRouter balance is temporarily unavailable." };

async function read(path, headers) {
  // Use direct HTTPS instead of the global proxy-aware fetch. Never relay the account token.
  const response = await fetch(`${ORIGIN}${path}`, {
    ...(headers ? { headers } : {}),
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok || response.redirected) {
    await response.body?.cancel();
    throw new Error("AgentRouter request failed");
  }
  const { success, data } = await response.json();
  if (success !== true || !data || typeof data !== "object") throw new Error("Invalid AgentRouter response");
  return data;
}

export async function getAgentRouterUsage(providerSpecificData) {
  const { agentRouterUserId: userId, agentRouterAccessToken: token } = providerSpecificData || {};
  if (!/^[1-9]\d{0,19}$/.test(userId || "") || typeof token !== "string" || !token) {
    return { message: "Configure the New API / One API user ID and access token in Edit Connection." };
  }
  try {
    const { id, quota } = await read("/api/user/self", { Authorization: `Bearer ${token}`, "New-Api-User": String(userId) });
    if ((id !== undefined && String(id) !== String(userId)) || !Number.isSafeInteger(quota)) return UNAVAILABLE;
    // An explicit divisor is always units per USD, independent of the gateway's display currency.
    const divisor = providerSpecificData.agentRouterQuotaPerUnit;
    const manual = Number.isFinite(divisor) && divisor > 0;
    const status = manual ? null : await read("/api/status").catch(() => null);
    const unit = manual ? divisor : status?.quota_per_unit;
    const display = manual ? "USD" : status?.quota_display_type;
    const rate = display === "USD" ? 1 : display === "CNY" ? status?.usd_exchange_rate : null;
    const converted = Number.isFinite(unit) && unit > 0 && Number.isFinite(rate) && rate > 0 ? quota / unit * rate : NaN;
    const balance = Number.isFinite(converted)
      ? { total: converted, currency: display, quotaUnits: quota }
      : { total: quota, currency: "quota units" };
    return { quotas: { Balance: { ...balance, isCreditBalance: true } } };
  } catch {
    return UNAVAILABLE;
  }
}
