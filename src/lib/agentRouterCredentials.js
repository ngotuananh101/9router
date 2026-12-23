// A blank field restores automatic conversion. Reject non-decimal coercions (e.g. true, [1], 0x10).
export function parseAgentRouterQuotaPerUnit(value) {
  const input = typeof value === "string" ? value.trim() : value;
  if (input === "" || input === null) return null;
  const decimal = typeof input === "string" && /^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(input);
  const divisor = decimal ? Number(input) : input;
  return Number.isFinite(divisor) && divisor > 0 ? divisor : NaN;
}

export function normalizeAgentRouterCredentials(provider, incoming) {
  const fields = incoming && typeof incoming === "object" && !Array.isArray(incoming) ? incoming : {};
  const { agentRouterUserId, agentRouterAccessToken, agentRouterHasAccessToken, agentRouterQuotaPerUnit, ...data } = fields;
  if (provider !== "agentrouter") return { data };

  if (agentRouterQuotaPerUnit !== undefined) {
    const divisor = parseAgentRouterQuotaPerUnit(agentRouterQuotaPerUnit);
    if (Number.isNaN(divisor)) return { error: "Quota units per USD must be a positive number." };
    data.agentRouterQuotaPerUnit = divisor;
  }

  if (agentRouterUserId !== undefined) {
    const id = typeof agentRouterUserId === "string" ? agentRouterUserId.trim() : agentRouterUserId;
    if (id === "" || id === null) data.agentRouterUserId = null;
    else if (typeof id === "string" && /^[1-9]\d{0,19}$/.test(id)) data.agentRouterUserId = id;
    else return { error: "New API / One API user ID must be a positive integer." };
  }
  if (agentRouterAccessToken === null) {
    data.agentRouterAccessToken = null;
  } else if (agentRouterAccessToken !== undefined) {
    if (typeof agentRouterAccessToken !== "string") return { error: "Invalid AgentRouter access token." };
    const token = agentRouterAccessToken.trim();
    if (token.length > 4096 || /[^\x21-\x7e]/.test(token)) return { error: "Invalid AgentRouter access token." };
    if (token) data.agentRouterAccessToken = token;
  }
  return { data };
}

export function redactAgentRouterCredentials(connection, { includeConfigured = false } = {}) {
  const original = connection.providerSpecificData;
  if (!original || typeof original !== "object" || Array.isArray(original)) return connection;
  if (connection.provider !== "agentrouter" && !("agentRouterAccessToken" in original) && !("agentRouterHasAccessToken" in original)) return connection;
  const { agentRouterAccessToken, agentRouterHasAccessToken, ...providerSpecificData } = original;
  if (includeConfigured && connection.provider === "agentrouter") {
    providerSpecificData.agentRouterHasAccessToken = typeof agentRouterAccessToken === "string" && !!agentRouterAccessToken;
  }
  return { ...connection, providerSpecificData };
}
