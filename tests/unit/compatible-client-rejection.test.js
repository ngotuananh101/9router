import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Keep the real router, translation, account selection and SQLite writes. Neither
// the dashboard's internal fetch nor the executor can reach a network here.
const upstream = vi.hoisted(() => vi.fn());
vi.mock("open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: upstream }));
vi.mock("@/shared/utils/machineId", () => ({ getConsistentMachineId: async () => "test" }));
vi.mock("next/server", () => ({ NextResponse: Response }));

const node = "openai-compatible-responses-local";
const other = "openai-compatible-responses-other";
const model = `${node}/local-model`;
const denied = { code: "client_not_allowed", type: "permission_error", message: "Denied by policy" };
const failed = { type: "response.failed", response: { status: "failed", error: denied } };
const completed = { type: "response.completed", response: { status: "completed" } };
const frame = (data) => `event: ${data.type}\r\ndata: ${JSON.stringify(data)}\r\n\r\n`;
const sse = (text) => {
  const bytes = new TextEncoder().encode(text);
  const mid = Math.floor(bytes.length / 2);
  return new Response(new ReadableStream({ start(c) {
    c.enqueue(bytes.slice(0, mid));
    c.enqueue(bytes.slice(mid));
    c.close();
  } }), { headers: { "Content-Type": "text/event-stream" } });
};
let dir, db, handleChat, pingModelByKind, connections;

function chat({ stream = false, responses = false, target = model } = {}) {
  const input = responses ? { input: "hello" } : { messages: [{ role: "user", content: "hello" }] };
  return handleChat(new Request(`http://test.invalid/api/v1/${responses ? "responses" : "chat/completions"}`, {
    method: "POST", body: JSON.stringify({ model: target, stream, ...input }),
    headers: { "Content-Type": "application/json" },
  }));
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "9r-policy-"));
  vi.stubEnv("DATA_DIR", dir);
  vi.stubEnv("ENABLE_REQUEST_LOGS", "false");
  vi.stubGlobal("_dbAdapter", undefined);
  vi.stubGlobal("fetch", (url, options) => {
    if (new URL(url).pathname !== "/api/v1/chat/completions") throw new Error("Unexpected fetch");
    return handleChat(new Request(url, options));
  });
  db = await import("@/lib/db/index.js");
  ({ handleChat } = await import("@/sse/handlers/chat.js"));
  ({ pingModelByKind } = await import("@/app/api/models/test/ping.js"));
  await db.updateSettings({ requireApiKey: false });
  connections = [];
  for (const provider of [node, other]) {
    const data = {
      baseUrl: "https://upstream.invalid/v1", apiType: "responses",
      codexFingerprint: true, customHeaders: { "X-Node-Setting": "original" },
    };
    await db.createProviderNode({ id: provider, type: "openai-compatible", name: provider, prefix: provider, ...data });
    for (const name of ["one", "two"]) {
      connections.push(await db.createProviderConnection({
        provider, name, apiKey: `test-${name}`, authType: "apikey", providerSpecificData: data,
      }));
    }
  }
  await db.createCombo({ name: "local-combo", models: [model, `${other}/local-model`] });
});

beforeEach(async () => {
  upstream.mockReset().mockImplementation(async () => sse(frame(completed)));
  await db.updateSettings({ providerOverrides: {} });
  for (const c of connections) await db.updateProviderConnection(c.id, { isActive: true, testStatus: "active" });
});

afterAll(() => {
  globalThis._dbAdapter?.instance?.close?.();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

async function expectShutdown() {
  expect(upstream).toHaveBeenCalledTimes(1);
  expect(await db.getProviderConnections({ provider: node, isActive: true })).toHaveLength(0);
  expect(await db.getProviderConnections({ provider: other, isActive: true })).toHaveLength(2);
  expect((await chat()).ok).toBe(false);
  expect(upstream).toHaveBeenCalledTimes(1);
}

describe("custom provider client policy", () => {
  const gatewayError = {
    code: "client_not_allowed", type: "permission_error",
    message: "本站 OpenAI 模型仅支持最新官方交互式编程客户端使用，请升级客户端至最新版本后重试",
  };

  it.each(["HTTP", "SSE"])("reports an %s refusal to Claude Code even after Test Model succeeds", async (transport) => {
    expect((await pingModelByKind(model, "llm")).ok).toBe(true);
    upstream.mockClear();
    upstream.mockResolvedValueOnce(transport === "HTTP"
      ? Response.json({ error: gatewayError }, { status: 403 })
      : sse(frame({ type: "response.failed", response: { status: "failed", error: gatewayError } })));
    const result = await handleChat(new Request("http://test.invalid/api/v1/messages?beta=true", {
      method: "POST",
      headers: { "Content-Type": "application/json", "User-Agent": "claude-cli/2.1.0", "x-app": "cli" },
      body: JSON.stringify({ model, stream: true, max_tokens: 4096, messages: [{ role: "user", content: "hello" }] }),
    }));
    if (transport === "HTTP") {
      expect(result.status).toBe(403);
      expect(result.headers.get("x-should-retry")).toBe("false");
      expect(await result.json()).toMatchObject({ type: "error", error: gatewayError });
    } else {
      const text = await result.text();
      expect(text.match(/^event: error$/gm)).toHaveLength(1);
      expect(text).toContain(gatewayError.message);
      expect(text).not.toMatch(/message_stop|\[DONE\]/);
    }
    await expectShutdown();
  });

  it("stops both account and combo fallback on an explicit HTTP refusal", async () => {
    upstream.mockResolvedValueOnce(Response.json({ error: denied }, { status: 403 }));
    const result = await chat({ target: "local-combo" });
    expect(result.status).toBe(403);
    expect((await result.json()).error.code).toBe("client_not_allowed");
    await expectShutdown();
  });

  it.each([
    ["HTTP message", () => new Response("Your client is outdated. Please upgrade.", { status: 403 })],
    ["JSON error", () => Response.json({ error: { code: "invalid_client", message: "not accepted" } })],
    ["retryable HTTP status with explicit refusal", () => Response.json({ error: denied }, { status: 503 })],
    ["HTTP error with SSE body", () => new Response(frame(failed), { status: 403, headers: { "Content-Type": "text/event-stream" } })],
    ["top-level error code", () => Response.json({ code: denied.code, message: denied.message })],
    ["failed Response", () => sse(frame(failed))],
    ["data-only error", () => sse(`data: ${JSON.stringify({ ...denied, type: "error" })}\n\n`)],
    ["unwrapped permission error", () => sse(`data: ${JSON.stringify(denied)}\n\n`)],
  ])("Test Model fails and disables only this node on %s", async (_, reply) => {
    upstream.mockResolvedValueOnce(reply());
    const result = await pingModelByKind(model, "llm");
    expect(result.ok).toBe(false);
    expect(result.status).toBe(403);
    await expectShutdown();
  });

  it.each([true, false])("detects late streaming refusal before translation (native responses: %s)", async (responses) => {
    const delta = { type: "response.output_text.delta", delta: "hello", output_index: 0 };
    upstream.mockResolvedValueOnce(sse(frame(delta) + frame(failed)));
    const result = await chat({ responses, stream: true });
    const body = await result.text();
    expect(body).toContain("client_not_allowed");
    if (responses) expect(body.match(/^event: response.failed$/gm)).toHaveLength(1);
    await expectShutdown();
  });

  it("does not send a second combo request after an empty rejected stream", async () => {
    upstream.mockResolvedValueOnce(sse(frame({ type: "error", error: denied })));
    const result = await chat({ target: "local-combo", responses: true, stream: true });
    expect(await result.text()).toContain("client_not_allowed");
    await expectShutdown();
  });

  it("does not disable a node for an ordinary 403", async () => {
    upstream.mockResolvedValueOnce(Response.json({ error: { code: "insufficient_quota" } }, { status: 403 }));
    expect((await chat()).ok).toBe(true);
    expect(upstream).toHaveBeenCalledTimes(2);
    expect(await db.getProviderConnections({ provider: node, isActive: true })).toHaveLength(2);
  });

  it.each([["max_output_tokens", "length"], ["content_filter", "content_filter"]])(
    "does not retry a legitimate response.incomplete (%s)", async (reason, finish) => {
      const event = { type: "response.incomplete", response: { status: "incomplete", incomplete_details: { reason } } };
      upstream.mockResolvedValueOnce(sse(frame(event)));
      const result = await chat();
      expect(upstream).toHaveBeenCalledTimes(1);
      expect((await result.json()).choices[0].finish_reason).toBe(finish);
      expect(await db.getProviderConnections({ provider: node, isActive: true })).toHaveLength(2);
    }
  );

  it("does not treat generated text as an upstream refusal", async () => {
    const item = { type: "response.output_item.done", output_index: 0, item: { type: "message", role: "assistant",
      content: [{ type: "output_text", text: "invalid_client: Your client is outdated" }] } };
    upstream.mockResolvedValueOnce(sse(frame(item) + frame(completed)));
    const result = await chat();
    expect((await result.json()).choices[0].message.content).toContain("invalid_client");
    expect(await db.getProviderConnections({ provider: node, isActive: true })).toHaveLength(2);
  });

  it("does not report conversion errors as empty successful choices", async () => {
    upstream.mockImplementation(async () => sse(frame({ type: "error", error: { message: "bad request", status: 400 } })));
    expect((await pingModelByKind(model, "llm")).ok).toBe(false);
    expect(await db.getProviderConnections({ provider: node, isActive: true })).toHaveLength(2);
  });
});

describe("outbound header integrity", () => {
  it("rejects ambiguous header names at the settings API without saving them", async () => {
    const { PUT } = await import("@/app/api/providers/[id]/overrides/route.js");
    const headers = { "X-Color": "red", "x-color": "blue" };
    const response = await PUT(new Request("http://test.invalid/", {
      method: "PUT", body: JSON.stringify({ headers }),
    }), { params: { id: node } });
    expect(response.status).toBe(400);
    expect((await db.getSettings()).providerOverrides).toEqual({});
  });

  it("rejects conflicting case variants before sending or leaking values", async () => {
    const headers = { "X-Example": "first-private", "x-example": "second-private" };
    await db.updateSettings({ providerOverrides: { [node]: { headers } } });
    const result = await chat();
    expect(upstream).not.toHaveBeenCalled();
    expect(result.status).toBe(400);
    expect(await result.text()).not.toContain("private");
  });

  it.each(["X-Node-Setting", "x-node-setting", "accept"])("does not overwrite a built header via %s", async (name) => {
    await db.updateSettings({ providerOverrides: { [node]: { headers: { [name]: "replacement" } } } });
    expect((await chat()).status).toBe(400);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("cannot replace a connection's authorization via stored overrides", async () => {
    await db.updateSettings({ providerOverrides: { [node]: { headers: { Authorization: "Bearer fake" } } } });
    expect((await chat()).status).toBe(400);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("coalesces identical headers and negotiates the actual upstream stream for Test Model", async () => {
    const headers = { "X-Example": "ok", "x-EXAMPLE": "ok" };
    await db.updateSettings({ providerOverrides: { [node]: { headers } } });
    expect((await pingModelByKind(model, "llm")).ok).toBe(true);
    const [, options] = upstream.mock.calls[0];
    expect(new Headers(options.headers).get("x-example")).toBe("ok");
    expect(JSON.parse(options.body).stream).toBe(true);
    expect(new Headers(options.headers).get("accept")).toBe("text/event-stream");
  });
});
