import { getProviderNodes } from "@/lib/localDb";
import { getAgentRouterCatalog } from "@/lib/db/repos/agentrouterCatalogRepo.js";
import { getDisabledModels } from "@/lib/disabledModelsDb";
import { getModelUpstreamId, PROVIDER_ID_TO_ALIAS } from "open-sse/config/providerModels.js";
import { canonicalProvider, normalizeModelId, RESERVED_PROVIDER_PREFIXES } from "@/shared/utils/modelIdentity.js";
import { getComboModels, getModelInfo } from "./model.js";

export async function loadModelAvailability() {
  const [disabled, agentRouterCatalog] = await Promise.all([getDisabledModels(), getAgentRouterCatalog()]);
  const entries = [...Object.entries(disabled), ["agentrouter", agentRouterCatalog?.unavailableIds]]
    .filter(([, ids]) => Array.isArray(ids) && ids.length > 0);
  const nodes = entries.some(([key]) => !RESERVED_PROVIDER_PREFIXES.has(key)) ? await getProviderNodes() : [];
  const byProvider = new Map();
  for (const [provider, ids] of entries) {
    const key = canonicalProvider(provider, nodes);
    const models = byProvider.get(key) || new Set();
    for (const id of ids) models.add(normalizeModelId(id));
    byProvider.set(key, models);
  }
  return {
    agentRouterModels: agentRouterCatalog?.models || [],
    isDisabled(provider, model) {
      const blocked = byProvider.get(canonicalProvider(provider, nodes));
      return !!blocked && (blocked.has("*") || blocked.has(normalizeModelId(model)));
    },
    hasDisabledModels(provider) {
      return byProvider.has(canonicalProvider(provider, nodes));
    },
  };
}

export async function filterAvailableComboMembers(members, isDisabled = async (availability, member) => {
  const { provider, model } = await getModelInfo(member);
  return !!provider && availability.isDisabled(provider, model);
}) {
  try {
    const availability = await loadModelAvailability();
    const remaining = [];
    for (const member of members) {
      if (!await isDisabled(availability, member)) remaining.push(member);
    }
    return remaining.length ? { models: remaining } : { response: modelDisabledResponse() };
  } catch {
    return { response: modelAvailabilityErrorResponse() };
  }
}

export function modelDisabledResponse() {
  return Response.json({ error: { message: "Model is disabled", code: "model_disabled" } }, { status: 403 });
}

export function modelAvailabilityErrorResponse() {
  return Response.json({ error: { message: "Model availability is temporarily unavailable" } }, { status: 503 });
}

// Preserve the policy response through media cores without penalizing an account.
export function modelAvailabilityFailure(response) {
  return response ? { success: false, response, status: response.status, modelAvailabilityDenied: true } : null;
}

export async function enforceModelAvailability(provider, model, { opaque = false, additionalModel } = {}) {
  try {
    const policy = await loadModelAvailability();
    if (policy.isDisabled(provider, model) || (additionalModel && policy.isDisabled(provider, additionalModel))) {
      return modelDisabledResponse();
    }
    if (opaque && policy.hasDisabledModels(provider)) {
      return Response.json({ error: { message: "An explicit model is required for this provider" } }, { status: 400 });
    }
    return null;
  } catch {
    return modelAvailabilityErrorResponse();
  }
}

export function isChatModelDisabled(availability, { provider, model }, body) {
  return !!provider && (availability.isDisabled(provider, model) ||
    availability.isDisabled(provider, getModelUpstreamId(PROVIDER_ID_TO_ALIAS[provider] || provider, model, body)));
}

export async function isChatTargetDisabled(availability, target, body, resolved) {
  if (isChatModelDisabled(availability, resolved || await getModelInfo(target), body)) return true;
  const normalized = normalizeModelId(target);
  return normalized !== target && isChatModelDisabled(availability, await getModelInfo(normalized), body);
}

export async function filterDisabledComboMembers(members, availability, body, ancestors = new Set(), comboLookup) {
  const result = [];
  for (const member of members) {
    if (typeof member !== "string" || !member || ancestors.has(member)) continue;
    const cached = comboLookup && !member.includes("/") && Object.hasOwn(comboLookup, member);
    const nested = cached ? comboLookup[member] : await getComboModels(member);
    if (nested) {
      if (!Array.isArray(nested)) continue;
      const remaining = await filterDisabledComboMembers(nested, availability, body, new Set(ancestors).add(member), comboLookup);
      if (remaining.length) result.push(member);
      if (cached) {
        // Rank only eligible leaves. Keep combo edges: a cycle on this path may be reachable from a sibling.
        const eligible = new Set(remaining);
        comboLookup[member] = nested.filter((id) => eligible.has(id) ||
          (typeof id === "string" && !id.includes("/") && Object.hasOwn(comboLookup, id)));
      }
    } else if (!await isChatTargetDisabled(availability, member, body)) {
      result.push(member);
    }
  }
  return result;
}
