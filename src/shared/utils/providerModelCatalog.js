import { getModelKind, getModelsByProviderId } from "@/shared/constants/models";
import { applyQoderModelNames, getProviderCustomModelRows } from "@/shared/utils/providerCustomModels";
import { canonicalProvider, normalizeModelId } from "@/shared/utils/modelIdentity.js";

// Only use discovery automatically for providers whose dashboard supports a live
// catalog. Other /models endpoints remain opt-in import sources.
export const LIVE_CATALOG_PROVIDERS = ["cursor", "cline", "clinepass", "zed", "claude", "commandcode", "antigravity"];
const SUPPLEMENT_ENDPOINTS = {
  agentrouter: "/api/providers/agentrouter/sync-models",
  kilocode: "/api/providers/kilo/free-models",
};

const modelRows = (value) => Array.isArray(value)
  ? value.filter((model) => typeof model?.id === "string" && model.id)
  : [];

function uniqueRows(rows) {
  const seen = new Set();
  return rows.filter(({ id }) => {
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

export function resolveProviderCatalog(providerId, { live, supplemental, customModels = [], alias } = {}) {
  const rows = modelRows(live);
  const base = rows.length > 0 ? rows : getModelsByProviderId(providerId);
  return applyQoderModelNames(uniqueRows([...base, ...modelRows(supplemental)]), customModels, alias);
}

export function resolveProviderModelRows({ catalog = [], customModels, modelAliases, alias, kind = "llm", includeVision = false }) {
  const builtIn = catalog.filter((model) => getModelKind(model, "llm") === kind);
  const custom = getProviderCustomModelRows({
    providerAlias: alias,
    builtInModels: builtIn,
    customModels,
    modelAliases,
    type: kind,
    includeLegacyAliases: kind === "llm",
  });
  if (kind === "llm" && includeVision) {
    // Some chat-routable vision models are registered as imageToText.
    custom.push(...getProviderCustomModelRows({
      providerAlias: alias,
      builtInModels: [...builtIn, ...custom],
      customModels,
      type: "imageToText",
      includeLegacyAliases: false,
    }));
  }
  return { builtIn, custom };
}

// Use the same provider/model identity rules as the gateway, including compatible
// prefixes and thinking/context suffixes. Keep the original keys for restoring rows.
export function storedProviderModelIds(modelMap, providerId, nodes = []) {
  const canonical = canonicalProvider(providerId, nodes);
  return Object.entries(modelMap || {}).flatMap(([key, ids]) =>
    Array.isArray(ids) && canonicalProvider(key, nodes) === canonical
      ? ids.filter((id) => typeof id === "string").map((id) => ({ key, id }))
      : []
  );
}

export function providerModelBlockSet(modelMap, providerId, nodes) {
  return new Set(storedProviderModelIds(modelMap, providerId, nodes).map(({ id }) => normalizeModelId(id)));
}

const connectionRows = (connections) => Array.isArray(connections) ? connections : [];

async function readCatalog(url, { signal, fetcher = fetch } = {}) {
  try {
    const response = await fetcher(url, { cache: "no-store", signal });
    const data = await response.json();
    return response.ok ? data : { error: data?.error || `HTTP ${response.status}` };
  } catch {
    return { error: "Could not load the model catalog." };
  }
}

export async function fetchProviderLiveCatalog(providerId, connections, options) {
  if (!LIVE_CATALOG_PROVIDERS.includes(providerId)) return { models: [] };
  const ids = [...new Set(connectionRows(connections).filter((connection) =>
    connection?.provider === providerId && connection.isActive !== false && connection.id
  ).map(({ id }) => id))];
  const results = await Promise.all(ids.map((id) => readCatalog(`/api/providers/${encodeURIComponent(id)}/models`, options)));
  const models = uniqueRows(results.flatMap((result) => modelRows(result?.models)));
  const warning = results.find((result) => result?.warning)?.warning ||
    (!models.length && results.length > 0 && (results.find((result) => result?.error)?.error || "No live models were returned."));
  return { models, warning };
}

export async function fetchProviderCatalogSupplement(providerId, options) {
  const endpoint = Object.hasOwn(SUPPLEMENT_ENDPOINTS, providerId) && SUPPLEMENT_ENDPOINTS[providerId];
  if (!endpoint) return null;
  return readCatalog(endpoint, options);
}

export async function fetchDashboardCatalogInputs(connections, options) {
  const providers = [...new Set(connectionRows(connections).filter((connection) =>
    connection?.provider && connection.isActive !== false
  ).map(({ provider }) => provider))];
  const entries = await Promise.all(providers.map(async (provider) => {
    const [live, supplement] = await Promise.all([
      fetchProviderLiveCatalog(provider, connections, options),
      fetchProviderCatalogSupplement(provider, options),
    ]);
    return { provider, live: live.models, supplement };
  }));
  return {
    liveModels: Object.fromEntries(entries.map(({ provider, live }) => [provider, live])),
    supplementalModels: Object.fromEntries(entries.map(({ provider, supplement }) => [provider, supplement?.models])),
    unavailableModels: Object.fromEntries(entries.map(({ provider, supplement }) => [provider, supplement?.unavailableIds])),
    failedSupplements: entries.filter(({ provider, supplement }) =>
      provider === "agentrouter" && supplement?.error
    ).map(({ provider }) => provider),
  };
}
