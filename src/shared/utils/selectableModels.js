import { filterAvailableAccounts, getEarliestModelLockUntil } from "open-sse/services/accountFallback.js";
import { getModelsByProviderId, getModelKind } from "@/shared/constants/models";
import { normalizeModelId } from "@/shared/utils/modelIdentity.js";
import { providerModelBlockSet, resolveProviderCatalog, resolveProviderModelRows } from "@/shared/utils/providerModelCatalog.js";
import {
  OAUTH_PROVIDERS,
  APIKEY_PROVIDERS,
  FREE_PROVIDERS,
  FREE_TIER_PROVIDERS,
  AI_PROVIDERS,
  isOpenAICompatibleProvider,
  isAnthropicCompatibleProvider,
  getProviderAlias,
} from "@/shared/constants/providers";
import { getDeactivatedProviderIds } from "@/shared/utils/connectionStatus";

// Provider order: OAuth first, then Free Tier, then API Key (matches dashboard/providers)
export const PROVIDER_ORDER = [
  ...Object.keys(OAUTH_PROVIDERS),
  ...Object.keys(FREE_PROVIDERS),
  ...Object.keys(FREE_TIER_PROVIDERS),
  ...Object.keys(APIKEY_PROVIDERS),
];

// Authentication requirements are independent of billing category: no-auth
// providers such as SearXNG can live outside the "free" group.
export const NO_AUTH_PROVIDER_IDS = Object.keys(AI_PROVIDERS)
  .filter((id) => AI_PROVIDERS[id].noAuth && !AI_PROVIDERS[id].hidden);

// Only these registry validation URLs are also OpenAI-style model catalogs.
export const REGISTRY_MODEL_ENDPOINTS = [
  "api-airforce", "baidu", "bazaarlink", "bluesminds", "deeprelay", "featherless",
  "kilo-gateway", "llm7", "morph", "opendesign-go", "poolside", "qwencloud", "sambanova",
  "sensenova", "sensenova-intl", "tencent", "tokenrouter", "venice", "xiaomi-mimo",
];

export const LIVE_CATALOG_PROVIDERS = [
  ...REGISTRY_MODEL_ENDPOINTS,
  "cursor", "cline", "clinepass", "zed", "claude", "commandcode", "codebuddy-cn", "codebuddy-intl",
  "antigravity", "codex", "gemini-cli", "github", "grok-cli", "kiro", "kimchi", "qoder", "qoder-cn",
  "agnes", "alicode", "alicode-intl", "alims-intl", "anthropic", "atria", "bai", "byteplus",
  "cerebras", "chutes", "cohere", "dahl", "deepseek", "fireworks", "gemini", "groq", "hyperbolic",
  "minimax", "mistral", "muse", "nebius", "nous", "nvidia", "ollama", "ollama-local", "openai",
  "openrouter", "perplexity", "perplexity-agent", "siliconflow", "synthetic", "together",
  "tokenharbor", "vercel-ai-gateway", "volcengine-ark", "xai", "blackbox", "xiaomi-tokenplan",
  "glm", "glm-cn", "kimi", "minimax-code", "minimax-code-global", "opencode-go", "opencode-zen", "kilocode", "alitp-intl",
];

const BAD_STATUSES = new Set(["error", "expired", "failed", "invalid"]);

export function selectCatalogAccount(connections, lastFailed) {
  const now = Date.now();
  const available = filterAvailableAccounts(connections).filter((conn) => {
    if (conn.isActive === false || BAD_STATUSES.has(conn.testStatus) || getEarliestModelLockUntil(conn)) return false;
    const expiresAt = conn.expiresAt || conn.tokenExpiresAt;
    if (!conn.apiKey && !conn.refreshToken && expiresAt && new Date(expiresAt).getTime() <= now) return false;
    return true;
  });
  // Preserve connection priority within each health tier.
  const healthy = (conn) => conn.testStatus === "active" || conn.testStatus === "success";
  const ordered = [...available.filter(healthy), ...available.filter((conn) => !healthy(conn))];
  const index = ordered.findIndex((conn) => conn.id === lastFailed);
  return ordered[index + 1] || ordered[0];
}

export function supportsLiveCatalog(connection) {
  return LIVE_CATALOG_PROVIDERS.includes(connection.provider) && connection.isActive !== false;
}

export function mergeCatalogModels(provider, models) {
  const byId = new Map(models.map((model) => [model.id, model]));
  if (!byId.size) return [];
  for (const model of getModelsByProviderId(provider)) {
    if (byId.has(model.id)) continue;
    const kind = getModelKind(model);
    const base = model.upstreamModelId || (model.id.endsWith("[1m]") && model.id.slice(0, -4));
    if ((kind && kind !== "llm") || (base && byId.has(base))) {
      byId.set(model.id, model);
    }
  }
  return [...byId.values()];
}

export function activeCatalogProviders(connections) {
  return new Set(connections.filter(supportsLiveCatalog).map((conn) => conn.provider));
}

export function catalogModelsByProvider(catalogs) {
  return Object.fromEntries([...catalogs].map(([id, entry]) => [id, mergeCatalogModels(id, entry.models)]));
}

/**
 * Capabilities carried by a live catalog row, when the provider reports any.
 *
 * Live rows use their own field names (isVL / isReasoning / contextLength) and some
 * providers return only {id,name}; undefined lets callers fall back to /api/models.
 */
export const liveModelCaps = (model) => {
  if (!model) return undefined;
  const { isVL, isReasoning, contextLength, maxTokens, thinking_levels } = model;
  const hasLevels = Array.isArray(thinking_levels) && thinking_levels.length > 0;
  if (
    isVL === undefined &&
    isReasoning === undefined &&
    contextLength === undefined &&
    maxTokens === undefined && model.maxOutputTokens === undefined &&
    !hasLevels
  ) {
    return undefined;
  }
  return {
    vision: isVL === true,
    reasoning: isReasoning === true,
    contextWindow: contextLength,
    maxOutput: model.maxOutputTokens ?? maxTokens,
    ...(hasLevels ? { thinking_levels } : {}),
  };
};

export const TYPED_KINDS = new Set(["image", "tts", "stt", "embedding", "imageToText", "systemone"]);

export function buildStandardProviderModels({ alias, hardcodedModels, customModels, modelAliases, kindFilter }) {
  const { builtIn: catalog, custom: extras } = resolveProviderModelRows({
    catalog: hardcodedModels,
    alias,
    customModels,
    modelAliases,
    kind: TYPED_KINDS.has(kindFilter) ? kindFilter : "llm",
    includeVision: true,
  });
  return [
    ...catalog.map((m) => ({
      id: m.id, name: m.name || m.id, value: `${alias}/${m.id}`, kind: getModelKind(m), caps: liveModelCaps(m),
    })),
    ...extras.map(({ id, name, alias: label, fullModel, type, source }) => ({
      id, name: name || label || id, value: fullModel, isCustom: true,
      ...(source === "custom" ? { kind: type } : {}),
    })),
  ];
}

export const ALL_PROVIDERS = { ...OAUTH_PROVIDERS, ...FREE_PROVIDERS, ...FREE_TIER_PROVIDERS, ...APIKEY_PROVIDERS };

const asArray = (value) => (Array.isArray(value) ? value : []);

/**
 * Build the grouped, ordered, filtered model list shown by the pickers.
 *
 * @param {object} input
 * @param {Array} [input.connections]     Active connections, already filtered by kind (optional).
 * @param {Array} [input.allConnections]  Every connection, used to resolve custom-provider display names.
 * @param {string|null} [input.kindFilter]  e.g. "image" | "webSearch"; null/undefined = LLM picker.
 * @param {object} [input.modelAliases]   aliasName -> "providerAlias/modelId"
 * @param {Array}  [input.providerNodes]  Compatible-provider nodes
 * @param {Array}  [input.customModels]   Rows from /api/models/custom
 * @param {object} [input.disabledModels] alias -> [modelId]
 * @param {object} [input.liveModels]     { cursor: [], cline: [], clinepass: [], zed: [] }
 * @returns {Object<string, {name: string, alias: string, color: string, models: Array}>}
 */
export function buildModelGroups({
  connections,
  allConnections,
  kindFilter = null,
  modelAliases = {},
  providerNodes = [],
  customModels = [],
  disabledModels = {},
  liveModels = {},
  supplementalModels = {},
  unavailableModels = {},
  failedSupplements = [],
  providers = ALL_PROVIDERS,
} = {}) {
  const customModelsSafe = asArray(customModels);
  const supportsKind = (id) => !kindFilter || (AI_PROVIDERS[id]?.serviceKinds || ["llm"]).includes(kindFilter) ||
    (TYPED_KINDS.has(kindFilter) && customModelsSafe.some((model) =>
      model.providerAlias === getProviderAlias(id) && getModelKind(model) === kindFilter));
  const filteredActiveProviders = asArray(connections ?? allConnections)
    .filter((connection) => connection?.provider && connection.isActive !== false && supportsKind(connection.provider));
  const effectiveConnections = asArray(allConnections ?? connections);
  const providerNodesSafe = asArray(providerNodes);
  const modelAliasesSafe = modelAliases || {};
  const disabledModelsSafe = disabledModels || {};
  const allProviders = providers || ALL_PROVIDERS;
  // Paused providers (every connection of theirs is inactive) drop out; providers
  // with no connection row at all stay, e.g. keyless local endpoints.
  const deactivatedProviderIds = getDeactivatedProviderIds(effectiveConnections);
  const live = liveModels || {};

  const groups = {};

  // Kinds where the provider IS the model (no per-model selection needed)
  const PROVIDER_AS_MODEL_KINDS = new Set(["webSearch", "webFetch"]);
  // For these kinds, providers without hardcoded models can still be picked (provider-as-model fallback)
  const ALLOW_PROVIDER_FALLBACK_KINDS = new Set(["tts", "image", "webFetch"]);

  // Get all active provider IDs from connections (filtered by kindFilter if set)
  const activeConnectionIds = filteredActiveProviders.map(p => p.provider);

  // No-auth providers: filter by kindFilter as well
  const noAuthIds = NO_AUTH_PROVIDER_IDS.filter(supportsKind);

  // Compatible nodes (OpenAI/Anthropic Compatible) that already have user-added
  // custom models should be selectable even without an API-key connection. Local /
  // self-hosted endpoints (Ollama, internal relays, etc.) don't always need a stored
  // key, so gating on connections hides models the user already added. These nodes
  // are LLM-only, so only surface them when no kind filter is active.
  // See #4177, #2113, #2119, #1988.
  const existingNodeIds = new Set((providerNodesSafe || []).map((n) => n?.id).filter(Boolean));
  const compatibleNodeIds = kindFilter
    ? []
    : customModelsSafe
        .map((m) => m.providerAlias)
        .filter((alias) =>
          (isOpenAICompatibleProvider(alias) || isAnthropicCompatibleProvider(alias)) &&
          existingNodeIds.has(alias) &&
          !deactivatedProviderIds.has(alias)
        );

  // Only show connected providers (including both standard and custom)
  const providerIdsToShow = new Set([
    ...activeConnectionIds,  // Only connected providers
    ...noAuthIds,            // No-auth providers (kind-filtered)
    ...compatibleNodeIds,    // Compatible nodes with user-added models
  ].filter((id) => !deactivatedProviderIds.has(id) && !failedSupplements.includes(id)));

  // Sort by PROVIDER_ORDER
  const sortedProviderIds = [...providerIdsToShow].sort((a, b) => {
    const indexA = PROVIDER_ORDER.indexOf(a);
    const indexB = PROVIDER_ORDER.indexOf(b);
    return (indexA === -1 ? 999 : indexA) - (indexB === -1 ? 999 : indexB);
  });

  sortedProviderIds.forEach((providerId) => {
    const alias = getProviderAlias(providerId);
    const providerInfo = allProviders[providerId] || { name: providerId, color: "#666" };
    const isCustomProvider = isOpenAICompatibleProvider(providerId) || isAnthropicCompatibleProvider(providerId);

    // For provider-as-model kinds (webSearch/webFetch): emit a single entry where value === providerId
    if (kindFilter && PROVIDER_AS_MODEL_KINDS.has(kindFilter)) {
      groups[providerId] = {
        name: providerInfo.name,
        alias,
        color: providerInfo.color,
        models: [{ id: providerId, name: providerInfo.name, value: providerId }],
      };
      return;
    }

    if (isCustomProvider) {
      // Custom (openai/anthropic-compatible) providers are LLM-only — skip for typed media kinds
      if (kindFilter && TYPED_KINDS.has(kindFilter)) return;
      // Find connection object to get prefix synchronously without waiting for providerNodesSafe fetch
      const connection = filteredActiveProviders.find(p => p.provider === providerId) || effectiveConnections.find(p => p.provider === providerId);
      const matchedNode = providerNodesSafe.find(node => node.id === providerId);
      const displayName = matchedNode?.name || connection?.name || providerInfo.name;
      const nodePrefix = matchedNode?.prefix || connection?.providerSpecificData?.prefix || providerId;

      // The node ID is the storage key; its prefix is the routing key.
      const { custom } = resolveProviderModelRows({
        alias: providerId, customModels: customModelsSafe, modelAliases: modelAliasesSafe,
      });
      const mergedModels = custom.map(({ id, name, alias: label, source }) => ({
        id, name: name || label || id, value: `${nodePrefix}/${id}`, isCustom: source === "custom",
      }));

      // Always show compatible providers that are connected, even with no aliases.
      // When no aliases exist, show a placeholder so users know it's available.
      const modelsToShow = mergedModels.length > 0 ? mergedModels : [{
        id: `__placeholder__${providerId}`,
        name: `${nodePrefix}/model-id`,
        value: `${nodePrefix}/model-id`,
        isPlaceholder: true,
      }];

      groups[providerId] = {
        name: displayName,
        alias: nodePrefix,
        color: providerInfo.color,
        models: modelsToShow,
        isCustom: true,
        hasModels: mergedModels.length > 0,
      };
    } else {
      const hardcodedModels = resolveProviderCatalog(providerId, {
        live: live[providerId], supplemental: supplementalModels[providerId], customModels: customModelsSafe, alias,
      });
      let allModels = buildStandardProviderModels({
        alias, hardcodedModels, customModels: customModelsSafe, modelAliases: modelAliasesSafe, kindFilter,
      });

      // Provider-as-model fallback: providers that support the kind but have no hardcoded models
      // can still be picked (value = providerAlias). Skips embedding (always needs model).
      if (allModels.length === 0 && kindFilter && ALLOW_PROVIDER_FALLBACK_KINDS.has(kindFilter)) {
        const supports = (providerInfo.serviceKinds || ["llm"]).includes(kindFilter);
        if (supports) {
          allModels = [{ id: providerId, name: providerInfo.name, value: alias }];
        }
      }

      if (allModels.length > 0) {
        groups[providerId] = {
          name: providerInfo.name,
          alias: alias,
          color: providerInfo.color,
          models: allModels,
        };
      }
    }
  });

  Object.entries(groups).forEach(([providerId, group]) => {
    const disabled = providerModelBlockSet(disabledModelsSafe, providerId, providerNodesSafe);
    const unavailable = providerModelBlockSet(unavailableModels, providerId, providerNodesSafe);
    const allowlists = filteredActiveProviders.filter((p) => p.provider === providerId)
      .map((connection) => asArray(connection.providerSpecificData?.enabledModels));
    // Restrict the provider only if every active connection has an allowlist.
    const allowed = allowlists.length && allowlists.every((list) => list.length)
      ? new Set(allowlists.flat())
      : null;
    group.models = group.models.filter(({ id, value }) => {
      const normalized = normalizeModelId(id);
      return !disabled.has("*") && !disabled.has(normalized) && !unavailable.has(normalized) &&
        (!allowed || allowed.has(id) || allowed.has(value) || allowed.has(`${providerId}/${id}`) ||
          allowed.has(`${getProviderAlias(providerId)}/${id}`));
    });
    if (group.models.length === 0) delete groups[providerId];
  });

  return groups;
}

/**
 * Flatten grouped models to the routing values a caller can hand to a tool
 * ("alias/model-id"). Used by "Add All Active Models"; the picker reads groups
 * directly so it keeps names/kinds.
 */
export function collectModelValues(groups) {
  const values = [];
  const seen = new Set();
  Object.values(groups || {}).forEach((group) => {
    asArray(group?.models).forEach((model) => {
      const value = typeof model === "string" ? model : model?.value;
      if (!value || seen.has(value)) return;
      seen.add(value);
      values.push(value);
    });
  });
  return values;
}
