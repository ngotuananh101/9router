import { describe, expect, it } from "vitest";
import { buildModelGroups } from "@/shared/utils/selectableModels.js";
import { fetchDashboardCatalogInputs, fetchProviderLiveCatalog } from "@/shared/utils/providerModelCatalog.js";

const row = (id, extra = {}) => ({ id, name: id, ...extra });
const connection = (provider, enabledModels, extra = {}) => ({
  provider,
  isActive: true,
  ...(enabledModels === undefined ? {} : { providerSpecificData: { enabledModels } }),
  ...extra,
});
const ids = (provider, options) => buildModelGroups(options)[provider]?.models.map(({ id }) => id) ?? [];

const provider = "openai";
const liveModels = { openai: [row("alpha"), row("beta"), row("gamma")] };

describe("dashboard model catalog", () => {
  it.each([["missing allowlist", undefined], ["empty allowlist", []]])("keeps models available on an unrestricted active connection (%s)", (_, allowlist) => {
    expect(ids(provider, {
      connections: [connection(provider, ["alpha"]), connection(provider, allowlist)],
      liveModels,
    })).toEqual(["alpha", "beta", "gamma"]);
  });

  it("uses the union of active restrictions and ignores a paused unrestricted connection", () => {
    expect(ids(provider, {
      connections: [
        connection(provider, ["openai/alpha"]),
        connection(provider, ["beta"]),
        connection(provider, undefined, { isActive: false }),
      ],
      liveModels,
    })).toEqual(["alpha", "beta"]);
  });

  it("lists an alias-backed model that appears on a standard provider's detail page", () => {
    expect(ids(provider, {
      connections: [connection(provider)],
      liveModels,
      modelAliases: { "friendly-name": "openai/legacy-model" },
    })).toContain("legacy-model");
  });

  it("merges supplemental provider models without replacing or duplicating the main catalog", () => {
    expect(ids(provider, {
      connections: [connection(provider)],
      liveModels,
      supplementalModels: { openai: [row("beta"), row("new-model")] },
      unavailableModels: { openai: ["alpha", "removed-model"] },
      modelAliases: { legacy: "openai/removed-model" },
    })).toEqual(["beta", "gamma", "new-model"]);
  });

  it("matches disabled models by canonical compatible node ID or prefix", () => {
    const node = { id: "openai-compatible-chat-fixture", type: "openai-compatible", prefix: "local-gateway" };
    expect(ids(node.id, {
      connections: [connection(node.id)],
      providerNodes: [node],
      disabledModels: { [node.prefix]: ["vendor/alpha"] },
      customModels: ["vendor/alpha", "vendor/beta"].map((id) => row(id, { providerAlias: node.id })),
    })).toEqual(["vendor/beta"]);
  });

  it("uses only registered chat models for a compatible provider's chat catalog", () => {
    const node = { id: "openai-compatible-chat-local", type: "openai-compatible", prefix: "my-local" };
    const groups = buildModelGroups({
      providerNodes: [node],
      customModels: [
        row("chat", { providerAlias: node.id }),
        row("audio", { providerAlias: node.id, kind: "tts" }),
      ],
      modelAliases: { old: `${node.id}/legacy`, alternate: `${node.id}/legacy` },
    });
    expect(groups[node.id].models.map(({ value }) => value)).toEqual(["my-local/chat", "my-local/legacy"]);
  });

  it("merges active live catalogs even if another active account fails", async () => {
    const calls = [];
    const fetcher = async (url) => {
      calls.push(url);
      if (url.includes("/failed/")) throw new Error("Offline");
      const models = url.includes("/second/") ? [row("alpha"), row("beta")] : [row("alpha")];
      return Response.json({ models });
    };
    const accounts = ["first", "second", "failed", "paused", "first"].map((id) =>
      connection("zed", undefined, { id, isActive: id !== "paused" }));
    const detail = await fetchProviderLiveCatalog("zed", accounts, { fetcher });
    const picker = await fetchDashboardCatalogInputs(accounts, { fetcher });
    expect(detail.models.map(({ id }) => id)).toEqual(["alpha", "beta"]);
    expect(ids("zed", { connections: accounts, ...picker })).toEqual(["alpha", "beta"]);
    expect(calls).toEqual(["first", "second", "failed", "first", "second", "failed"].map((id) => `/api/providers/${id}/models`));
  });

  it("uses static AgentRouter models before the first sync", async () => {
    const connections = [connection("agentrouter")];
    const inputs = await fetchDashboardCatalogInputs(connections, {
      fetcher: async () => Response.json(null),
    });
    expect(ids("agentrouter", { connections, ...inputs }).length).toBeGreaterThan(0);
  });

  it("does not add static AgentRouter models when its availability snapshot cannot be loaded", async () => {
    const connections = [connection("agentrouter"), connection("openai")];
    const inputs = await fetchDashboardCatalogInputs(connections, {
      fetcher: async () => Response.json({ error: "Offline" }, { status: 503 }),
    });
    const groups = buildModelGroups({ connections, ...inputs });
    expect(groups.agentrouter).toBeUndefined();
    expect(groups.openai.models.length).toBeGreaterThan(0);
  });
});
