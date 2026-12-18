import { getProviderConnections } from "@/lib/db/repos/connectionsRepo.js";
import { getAgentRouterCatalog, saveAgentRouterCatalog } from "@/lib/db/repos/agentrouterCatalogRepo.js";

const CATALOG_URL = "https://agentrouter.org/v1/models";
let pendingSync;

async function fetchCatalog({ apiKey }) {
  const response = await fetch(CATALOG_URL, {
    headers: { Authorization: `Bearer ${apiKey}` },
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok || response.redirected) throw new Error("Catalog request failed");
  const { data } = await response.json();
  if (!Array.isArray(data)) throw new Error("Invalid catalog");
  return data.map((entry) => {
    const id = typeof entry?.id === "string" ? entry.id.trim() : "";
    if (!id) throw new Error("Invalid catalog model ID");
    return { id, name: typeof entry.name === "string" ? entry.name.trim() || id : id };
  });
}

export async function GET() {
  try {
    return Response.json(await getAgentRouterCatalog(), { headers: { "Cache-Control": "no-store" } });
  } catch {
    return Response.json({ error: "Could not load the saved AgentRouter catalog." }, { status: 503 });
  }
}

async function sync() {
  try {
    const connections = await getProviderConnections({ provider: "agentrouter", isActive: true });
    if (!connections.length || connections.some(({ apiKey }) => typeof apiKey !== "string" || !apiKey.trim())) {
      return Response.json({ error: "Every active AgentRouter connection needs an inference API key." }, { status: 400 });
    }
    const catalogs = await Promise.all(connections.map(fetchCatalog));
    const models = [...new Map(catalogs.flat().map((model) => [model.id, model])).values()];
    if (!models.length) throw new Error("Empty catalog");
    return Response.json(await saveAgentRouterCatalog(models));
  } catch {
    return Response.json({ error: "AgentRouter model sync failed. The saved catalog was not changed." }, { status: 502 });
  }
}

export async function POST() {
  if (pendingSync) return Response.json({ error: "AgentRouter model sync is already running." }, { status: 409 });
  pendingSync = sync();
  try {
    return await pendingSync;
  } finally {
    pendingSync = null;
  }
}
