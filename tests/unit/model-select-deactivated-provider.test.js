import { describe, it, expect } from "vitest";
import fs from "node:fs";
import { getDeactivatedProviderIds } from "@/shared/utils/connectionStatus.js";
import { buildModelGroups } from "@/shared/utils/selectableModels.js";

describe("getDeactivatedProviderIds", () => {
  it("identifies providers with connections where all are isActive === false", () => {
    const connections = [
      { provider: "openai-compatible-chat-1", name: "Conn 1", isActive: false },
      { provider: "openai-compatible-chat-1", name: "Conn 2", isActive: false },
      { provider: "gemini", name: "Gemini 1", isActive: false },
    ];
    const deactivated = getDeactivatedProviderIds(connections);
    expect(deactivated.has("openai-compatible-chat-1")).toBe(true);
    expect(deactivated.has("gemini")).toBe(true);
    expect(deactivated.size).toBe(2);
  });

  it("does not deactivate provider if at least one connection is active", () => {
    const connections = [
      { provider: "openai-compatible-chat-1", name: "Conn 1", isActive: false },
      { provider: "openai-compatible-chat-1", name: "Conn 2", isActive: true },
      { provider: "anthropic", name: "Anthropic 1", isActive: true },
    ];
    const deactivated = getDeactivatedProviderIds(connections);
    expect(deactivated.has("openai-compatible-chat-1")).toBe(false);
    expect(deactivated.has("anthropic")).toBe(false);
    expect(deactivated.size).toBe(0);
  });

  it("does not deactivate providers with 0 connections (e.g. keyless local Ollama)", () => {
    const connections = [
      { provider: "other-provider", name: "Other", isActive: false },
    ];
    const deactivated = getDeactivatedProviderIds(connections);
    // Provider not in connections array is not considered deactivated
    expect(deactivated.has("local-ollama-node")).toBe(false);
  });

  it("handles empty or null connections list safely", () => {
    expect(getDeactivatedProviderIds([]).size).toBe(0);
    expect(getDeactivatedProviderIds(null).size).toBe(0);
    expect(getDeactivatedProviderIds(undefined).size).toBe(0);
  });
});

describe("ModelSelectModal catalog for deactivated providers", () => {
  it("omits paused standard and compatible providers but retains a keyless node", () => {
    const paused = "openai-compatible-chat-paused";
    const keyless = "openai-compatible-chat-keyless";
    const groups = buildModelGroups({
      allConnections: [{ provider: paused, isActive: false }, { provider: "openai", isActive: false }],
      providerNodes: [{ id: paused }, { id: keyless }],
      customModels: [paused, keyless].map((providerAlias) => ({ providerAlias, id: "local-model" })),
    });
    expect(groups[paused]).toBeUndefined();
    expect(groups.openai).toBeUndefined();
    expect(groups[keyless].models.map(({ id }) => id)).toEqual(["local-model"]);
  });

  it("loads all connections and delegates filtering to the shared picker catalog", () => {
    const fileUrl = new URL("../../src/shared/components/ModelSelectModal.js", import.meta.url);
    const src = fs.readFileSync(fileUrl, "utf-8");
    expect(src).toContain('readJson("/api/providers?include=models")');
    expect(src).toMatch(/return buildModelGroups\(/);
  });
});
