import { applyBareModelProviderFallback, canonicalProvider, normalizeModelId, parseModel } from "@/shared/utils/modelIdentity.js";
import { resolveBareModel } from "open-sse/services/model.js";
import { pruneComboMembers } from "./combosRepo.js";
import { getAdapter } from "../driver.js";
import { parseJson, stringifyJson } from "../helpers/jsonCol.js";
import { makeKv } from "../helpers/kvStore.js";

const aliasKv = makeKv("modelAliases");
const customKv = makeKv("customModels");
const mitmKv = makeKv("mitmAlias");

// modelAliases: key=alias, value=modelString
export async function getModelAliases() {
  return await aliasKv.getAll();
}

export async function setModelAlias(alias, model) {
  await aliasKv.set(alias, model);
}

export async function deleteModelAlias(alias) {
  return deleteAndPrune("modelAliases", alias, () => (member, comboNames) => member === alias && !comboNames.has(member));
}

// customModels: key=`${providerAlias}|${id}|${type}`, value=full model object
function customKey(providerAlias, id, type) {
  return `${providerAlias}|${id}|${type}`;
}

export async function getCustomModels() {
  const all = await customKv.getAll();
  return Object.values(all);
}

// Atomic upsert inside transaction to prevent duplicate races.
// Re-adding an existing model updates caps/name/transport without resetting omitted fields.
export async function addCustomModel({ providerAlias, id, type = "llm", name, caps, transport, upstreamModelId }) {
  const k = customKey(providerAlias, id, type);
  const db = await getAdapter();
  const cleanUpstream = typeof upstreamModelId === "string" && upstreamModelId.trim()
    ? upstreamModelId.trim()
    : null;
  let added = false;
  db.transaction(() => {
    const row = db.get(`SELECT value FROM kv WHERE scope = 'customModels' AND key = ?`, [k]);
    if (row) {
      const prev = parseJson(row.value) || {};
      const next = {
        ...prev,
        ...(name ? { name } : {}),
        ...(caps ? { caps } : {}),
        ...(transport ? { transport } : {}),
        ...(cleanUpstream ? { upstreamModelId: cleanUpstream } : {}),
      };
      db.run(`UPDATE kv SET value = ? WHERE scope = 'customModels' AND key = ?`, [stringifyJson(next), k]);
      return;
    }
    const value = stringifyJson({
      providerAlias,
      id,
      type,
      name: name || id,
      ...(caps ? { caps } : {}),
      ...(transport ? { transport } : {}),
      ...(cleanUpstream ? { upstreamModelId: cleanUpstream } : {}),
    });
    db.run(`INSERT INTO kv(scope, key, value) VALUES('customModels', ?, ?)`, [k, value]);
    added = true;
  });
  return added;
}

export async function deleteCustomModel({ providerAlias, id, type = "llm" }) {
  return deleteAndPrune("customModels", customKey(providerAlias, id, type), (db) => {
    const aliases = Object.fromEntries(db.all(`SELECT key, value FROM kv WHERE scope = 'modelAliases'`)
      .map(({ key, value }) => [key, parseJson(value)]));
    const nodes = db.all(`SELECT id, type, data FROM providerNodes`)
      .map(({ id, type, data }) => ({ id, type, prefix: parseJson(data, {}).prefix }));
    const targetProvider = canonicalProvider(providerAlias, nodes);
    const targetModel = normalizeModelId(id);
    const active = new Set(db.all(`SELECT DISTINCT provider FROM providerConnections WHERE isActive = 1 AND provider IN ('anthropic', 'claude')`)
      .map(({ provider }) => provider));
    const fallback = { hasAnthropic: active.has("anthropic"), hasClaude: active.has("claude") };
    return (member, comboNames) => {
      if (typeof member !== "string" || !member || comboNames.has(member)) return false;
      const parsed = parseModel(member);
      const resolved = parsed.isAlias
        ? applyBareModelProviderFallback(resolveBareModel(member, aliases, normalizeModelId(member)), fallback)
        : { provider: parsed.providerAlias, model: parsed.model };
      return canonicalProvider(resolved.provider, nodes) === targetProvider && normalizeModelId(resolved.model) === targetModel;
    };
  });
}

async function deleteAndPrune(scope, key, buildMatcher) {
  const db = await getAdapter();
  let result = { deleted: false, changedCombos: [] };
  db.transaction(() => {
    if (!db.get(`SELECT key FROM kv WHERE scope = ? AND key = ?`, [scope, key])) return;
    const matcher = buildMatcher(db);
    db.run(`DELETE FROM kv WHERE scope = ? AND key = ?`, [scope, key]);
    result = { deleted: true, changedCombos: pruneComboMembers(db, matcher) };
  });
  return result;
}

// mitmAlias: key=toolName, value=mappings object
export async function getMitmAlias(toolName) {
  if (toolName) {
    const v = await mitmKv.get(toolName);
    return v || {};
  }
  return await mitmKv.getAll();
}

export async function setMitmAliasAll(toolName, mappings) {
  await mitmKv.set(toolName, mappings || {});
}
