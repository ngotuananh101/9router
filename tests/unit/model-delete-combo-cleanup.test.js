import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

let dir, db, adapter, models;
beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "9router-delete-model-"));
  vi.stubEnv("DATA_DIR", dir);
  db = await import("@/lib/db/index.js");
  adapter = await (await import("@/lib/db/driver.js")).getAdapter();
  models = await import("@/sse/services/model.js");
});
afterAll(() => {
  vi.unstubAllEnvs();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

it("prunes equivalent model references from every combo without changing survivors", async () => {
  await db.addCustomModel({ providerAlias: "grok-cli", id: "vendor/m" });
  await db.setModelAlias("saved-alias", "gb/vendor/m");
  const one = await db.createCombo({ name: "One", kind: "llm", models: ["gcli/vendor/m", "other/vendor/m", "saved-alias", "grok-cli/vendor/m(high)", "other/last", "gcli/vendor/m"] });
  const two = await db.createCombo({ name: "Two", models: ["saved-alias", "One"] });
  await db.deleteCustomModel({ providerAlias: "grok-cli", id: "vendor/m" });
  expect(await db.getComboById(one.id)).toMatchObject({ name: "One", kind: "llm", models: ["other/vendor/m", "other/last"] });
  expect((await db.getComboById(two.id)).models).toEqual(["One"]);
  expect((await db.getModelAliases())["saved-alias"]).toBe("gb/vendor/m");
});

it("prunes a custom provider prefix and keeps an empty combo addressable locally", async () => {
  await db.createProviderNode({ id: "openai-compatible-db-cleanup", type: "openai-compatible", prefix: "cleanup" });
  await db.addCustomModel({ providerAlias: "openai-compatible-db-cleanup", id: "m", type: "tts" });
  const combo = await db.createCombo({ name: "gpt-empty-cleanup", models: ["cleanup/m[1m]"] });
  await db.deleteCustomModel({ providerAlias: "openai-compatible-db-cleanup", id: "m", type: "tts" });
  expect((await db.getComboById(combo.id)).models).toEqual([]);
  expect(await models.getComboModels(combo.name)).toEqual([]);
  expect((await models.getModelInfo(combo.name)).provider).toBeNull();
});

it("prunes bare IDs and built-in aliases using the dispatch provider, preserving colliding targets", async () => {
  await db.addCustomModel({ providerAlias: "openai", id: "gpt-custom" });
  await db.addCustomModel({ providerAlias: "gcli", id: "grok-build" });
  const combo = await db.createCombo({
    name: "Bare targets",
    models: ["gpt-custom", "gpt-custom[1m]", "codex/gpt-custom", "grok-build", "openai/grok-build"],
  });
  expect(await models.getModelInfo("gpt-custom")).toMatchObject({ provider: "openai", model: "gpt-custom" });
  expect(await models.getModelInfo("grok-build")).toMatchObject({ provider: "grok-cli", model: "grok-build" });
  await db.deleteCustomModel({ providerAlias: "openai", id: "gpt-custom" });
  await db.deleteCustomModel({ providerAlias: "gcli", id: "grok-build" });
  expect((await db.getComboById(combo.id)).models).toEqual(["codex/gpt-custom", "openai/grok-build"]);
});

it("prunes bare Claude targets only for the provider selected by dispatch", async () => {
  const connection = await db.createProviderConnection({ provider: "claude", authType: "oauth", isActive: true });
  try {
    await db.addCustomModel({ providerAlias: "claude", id: "claude-custom" });
    const combo = await db.createCombo({ name: "Claude targets", models: ["claude-custom", "anthropic/claude-custom"] });
    expect(await models.getModelInfo("claude-custom")).toMatchObject({ provider: "claude", model: "claude-custom" });
    await db.deleteCustomModel({ providerAlias: "claude", id: "claude-custom" });
    expect((await db.getComboById(combo.id)).models).toEqual(["anthropic/claude-custom"]);
  } finally {
    await db.deleteProviderConnection(connection.id);
  }
});

it("deleting only an alias removes only that alias from a combo", async () => {
  await db.setModelAlias("alias-delete", "or/vendor/m");
  await db.setModelAlias("alias-keep", "or/vendor/m");
  const combo = await db.createCombo({ name: "Aliases", models: ["alias-delete", "or/vendor/m", "alias-keep"] });
  await db.deleteModelAlias("alias-delete");
  expect((await db.getComboById(combo.id)).models).toEqual(["or/vendor/m", "alias-keep"]);
});

it("deleting a missing model or alias leaves every combo unchanged", async () => {
  const combo = await db.createCombo({ name: "Missing", models: ["openai/no-model", "no-alias"] });
  await db.deleteCustomModel({ providerAlias: "openai", id: "no-model" });
  await db.deleteModelAlias("no-alias");
  expect(await db.getComboById(combo.id)).toEqual(combo);
});

it("rolls model deletion back when the combo update fails", async () => {
  await db.addCustomModel({ providerAlias: "openai", id: "rollback" });
  const combo = await db.createCombo({ name: "Rollback", models: ["openai/rollback"] });
  adapter.run("CREATE TRIGGER rollback_combo BEFORE UPDATE OF models ON combos WHEN OLD.name = 'Rollback' BEGIN SELECT RAISE(ABORT, 'blocked'); END");
  try {
    await expect(db.deleteCustomModel({ providerAlias: "openai", id: "rollback" })).rejects.toThrow("blocked");
    expect((await db.getCustomModels()).some(({ id }) => id === "rollback")).toBe(true);
    expect(await db.getComboById(combo.id)).toEqual(combo);
  } finally {
    adapter.run("DROP TRIGGER rollback_combo");
  }
});
