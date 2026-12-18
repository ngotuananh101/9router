import agentrouter from "open-sse/providers/registry/agentrouter.js";
import { canonicalProvider, normalizeModelId } from "@/shared/utils/modelIdentity.js";
import { getAdapter } from "../driver.js";

const selectSnapshot = `SELECT value FROM kv WHERE scope = 'agentrouterCatalog' AND key = 'snapshot'`;

function readSnapshot(db) {
  const row = db.get(selectSnapshot);
  return row ? JSON.parse(row.value) : null;
}

export async function getAgentRouterCatalog() {
  return readSnapshot(await getAdapter());
}

export async function saveAgentRouterCatalog(models) {
  const db = await getAdapter();
  let snapshot;
  db.transaction(() => {
    const previous = readSnapshot(db);
    const known = new Set([
      ...agentrouter.models.map(({ id }) => id),
      ...(previous?.models || []).map(({ id }) => id),
      ...(previous?.unavailableIds || []),
    ]);
    for (const { value } of db.all(`SELECT value FROM kv WHERE scope = 'customModels'`)) {
      const { providerAlias, id, upstreamModelId } = JSON.parse(value);
      if (canonicalProvider(providerAlias) === agentrouter.id) known.add(upstreamModelId || id);
    }
    for (const { value } of db.all(`SELECT value FROM kv WHERE scope = 'modelAliases'`)) {
      const target = JSON.parse(value);
      const slash = typeof target === "string" ? target.indexOf("/") : -1;
      const provider = slash >= 0 ? target.slice(0, slash) : target?.provider;
      const model = slash >= 0 ? target.slice(slash + 1) : target?.model;
      if (typeof model === "string" && canonicalProvider(provider) === agentrouter.id) known.add(model);
    }
    const current = new Set(models.map(({ id }) => normalizeModelId(id)));
    const unavailableIds = [...known].filter((id) => !current.has(normalizeModelId(id))).sort();
    snapshot = { models, unavailableIds };
    db.run(`INSERT INTO kv (scope, key, value) VALUES ('agentrouterCatalog', 'snapshot', ?)
      ON CONFLICT(scope, key) DO UPDATE SET value = excluded.value`, [JSON.stringify(snapshot)]);
  });
  return snapshot;
}
