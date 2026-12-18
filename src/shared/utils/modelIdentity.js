import { parseModel as parseModelCore } from "open-sse/services/model.js";
import REGISTRY from "open-sse/providers/registry/index.js";
import { stripThinkingSuffix } from "open-sse/translator/concerns/thinkingUnified.js";
import { stripModelContextMarker } from "open-sse/utils/modelMarkers.js";

// Local provider alias overrides (HMR-friendly, applied on top of open-sse map)
const LOCAL_PROVIDER_ALIASES = {
  xmtp: "xiaomi-tokenplan",
  "xiaomi-tokenplan": "xiaomi-tokenplan",
};

export const RESERVED_PROVIDER_PREFIXES = new Set(Object.keys(LOCAL_PROVIDER_ALIASES));
for (const entry of REGISTRY) {
  RESERVED_PROVIDER_PREFIXES.add(entry.id);
  if (entry.alias) RESERVED_PROVIDER_PREFIXES.add(entry.alias);
  for (const alias of entry.aliases || []) RESERVED_PROVIDER_PREFIXES.add(alias);
}

export function parseModel(modelStr) {
  const parsed = parseModelCore(modelStr);
  if (parsed?.providerAlias && LOCAL_PROVIDER_ALIASES[parsed.providerAlias]) {
    return { ...parsed, provider: LOCAL_PROVIDER_ALIASES[parsed.providerAlias] };
  }
  return parsed;
}

export function canonicalProvider(provider, nodes = []) {
  if (!provider) return provider;
  if (RESERVED_PROVIDER_PREFIXES.has(provider)) return parseModel(`${provider}/`).provider;
  for (const type of ["openai-compatible", "anthropic-compatible", "custom-embedding"]) {
    const match = nodes.find((node) => node.type === type && node.prefix === provider);
    if (match) return match.id;
  }
  return parseModel(`${provider}/`).provider;
}

export function applyBareModelProviderFallback(info, { hasAnthropic, hasClaude }) {
  return info.provider === "anthropic" && !hasAnthropic && hasClaude
    ? { ...info, provider: "claude" }
    : info;
}

export function stripWebModelKind(target) {
  return typeof target === "string" ? target.replace(/\/(search|fetch)$/, "") : target;
}

export function normalizeModelId(model) {
  return stripThinkingSuffix(stripModelContextMarker(model).model);
}
