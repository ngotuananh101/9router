import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("@/shared/utils/machineId", () => ({ getConsistentMachineId: async () => "test" }));

const provider = "openai-compatible-responses-local";
const model = provider + "/local-model";
const calls = [];
const server = createServer(async (req, res) => {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  calls.push({ url: req.url, headers: req.headers, body: JSON.parse(raw) });
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  for (const event of [
    { type: "response.created", response: { id: "resp_1", model: "local-model" } },
    { type: "response.output_text.delta", delta: "hello", output_index: 0 },
    { type: "response.output_item.done", output_index: 0, item: {
      type: "message", role: "assistant", content: [{ type: "output_text", text: "hello" }],
    } },
    { type: "response.completed", response: { status: "completed" } },
  ]) res.write("event: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n");
  res.end();
});

let dir, handleChat, pingModelByKind;
beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "9router-headers-"));
  vi.stubEnv("DATA_DIR", dir);
  vi.stubEnv("NO_PROXY", "*");
  vi.stubEnv("CODEX_CLI_VERSION", "0.177.4");
  vi.stubEnv("ENABLE_REQUEST_LOGS", "false");
  vi.stubGlobal("_dbAdapter", undefined);
  // proxyFetch replaces global fetch on import. Save the original for teardown.
  vi.stubGlobal("fetch", globalThis.fetch);
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const db = await import("@/lib/db/index.js");
  ({ handleChat } = await import("@/sse/handlers/chat.js"));
  ({ pingModelByKind } = await import("@/app/api/models/test/ping.js"));
  // Only the dashboard's internal request is stubbed. The executor uses real HTTP.
  vi.stubGlobal("fetch", (url, options) => {
    if (new URL(url).pathname !== "/api/v1/chat/completions") throw new Error("Unexpected fetch");
    return handleChat(new Request(url, options));
  });
  await db.updateSettings({ requireApiKey: false });
  const data = {
    baseUrl: "http://127.0.0.1:" + server.address().port + "/v1",
    apiType: "responses",
    codexFingerprint: true,
    customHeaders: { "User-Agent": "codex_cli_rs/0.167.1", version: "0.167.1", "X-Trace": "trace-codex_cli_rs/0.167.1" },
  };
  await db.createProviderNode({ id: provider, name: provider, type: "openai-compatible", prefix: provider, ...data });
  await db.createProviderConnection({ provider, name: "local", apiKey: "test-key", authType: "apikey", providerSpecificData: data });
});

afterAll(async () => {
  await new Promise(resolve => server.close(resolve));
  globalThis._dbAdapter?.instance?.close?.();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

it("preserves provider headers for both Test Model and streaming Claude Messages", async () => {
  const probe = await pingModelByKind(model, "llm");
  expect(probe.ok).toBe(true);
  const result = await handleChat(new Request("http://test.invalid/api/v1/messages?beta=true", {
    method: "POST",
    headers: {
      "user-agent": "claude-cli/2.1.0", "x-app": "cli", "anthropic-version": "2023-06-01",
      "anthropic-beta": "test", accept: "application/json", "content-type": "application/json",
    },
    body: JSON.stringify({
      model, max_tokens: 4096, stream: true,
      system: [{ type: "text", text: "You are a coding assistant." }],
      messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
      tools: [{ name: "Read", description: "read", input_schema: { type: "object", properties: {} } }],
    }),
  }));
  expect(await result.text()).toContain("event: message_stop");
  expect(calls).toHaveLength(2);
  for (const { url, headers, body } of calls) {
    expect(url).toBe("/v1/responses");
    expect(body).toMatchObject({ model: "local-model", stream: true });
    expect(headers).toMatchObject({
      "user-agent": "codex_cli_rs/0.177.4", originator: "codex_cli_rs", version: "0.177.4",
      accept: "text/event-stream", "x-trace": "trace-codex_cli_rs/0.167.1",
    });
    for (const name of ["x-app", "anthropic-beta", "anthropic-version"]) expect(headers[name]).toBeUndefined();
  }
});
