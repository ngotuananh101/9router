// Per-API-key access control: every /v1 handler type is wired to the gate, the
// gate runs before any credential lookup, and a restricted key calling an allowed
// combo keeps combo failover (real combo.js).
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const fx = vi.hoisted(() => ({
  combos: [
    { id: "c1", name: "Main", models: ["openai/model-a", "openai/model-b"] },
  ],
  keys: {},
  disabled: {},
  aliases: {},
  policyError: false,
  failingModelLookup: null,
  settings: {},
  customModels: [],
  connections: [],
}));
const mocks = vi.hoisted(() => ({
  getProviderCredentials: vi.fn(),
  handleChatCore: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({
  getSettings: async () => ({ requireApiKey: false, comboStrategy: "fallback", ...fx.settings }),
  getModelAliases: async () => fx.aliases,
  getComboByName: async (name) => {
    if (name === fx.failingModelLookup) throw new Error("private DB path");
    return fx.combos.find((c) => c.name === name) || null;
  },
  getProviderNodes: async () => [],
  getCombos: async () => fx.combos,
  getProviderConnections: async () => fx.connections,
  getProviderConnectionById: async () => null,
  getCustomModels: async () => fx.customModels,
}));
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: async () => {
  if (fx.policyError) throw new Error("private DB path");
  return fx.disabled;
} }));
vi.mock("@/lib/db/repos/combosRepo.js", () => ({ getCombos: async () => fx.combos }));
vi.mock("@/lib/db/repos/apiKeysRepo.js", () => ({ getApiKeyByKey: async (k) => fx.keys[k] || null }));
vi.mock("@/lib/usageDb.js", () => ({ saveRequestUsage: vi.fn(async () => {}) }));
vi.mock("@/sse/services/auth.js", () => ({
  getProviderCredentials: mocks.getProviderCredentials,
  markAccountUnavailable: vi.fn(async () => ({ shouldFallback: false })),
  clearAccountError: vi.fn(),
  extractApiKey: (request) => {
    const a = request.headers.get("Authorization");
    return a?.startsWith("Bearer ") ? a.slice(7) : request.headers.get("x-api-key");
  },
  isValidApiKey: async () => true,
}));
vi.mock("@/sse/services/tokenRefresh.js", () => ({
  checkAndRefreshToken: async (_p, c) => c,
  updateProviderCredentials: vi.fn(),
}));
vi.mock("open-sse/handlers/chatCore.js", () => ({ handleChatCore: mocks.handleChatCore }));

const { handleChat } = await import("../../src/sse/handlers/chat.js");
const { handleEmbeddings } = await import("../../src/sse/handlers/embeddings.js");
const { handleImageGeneration } = await import("../../src/sse/handlers/imageGeneration.js");
const { handleTts } = await import("../../src/sse/handlers/tts.js");
const { handleStt } = await import("../../src/sse/handlers/stt.js");
const { handleVideoCreate } = await import("../../src/sse/handlers/videoGeneration.js");
const { handleSearch } = await import("../../src/sse/handlers/search.js");
const { handleFetch } = await import("../../src/sse/handlers/fetch.js");
const { handleSystemone } = await import("../../src/sse/handlers/systemone.js");
const geminiRoute = await import("../../src/app/api/v1beta/models/[...path]/route.js");
const modelsRoute = await import("../../src/app/api/v1/models/route.js");
const modelsKindRoute = await import("../../src/app/api/v1/models/[...model]/route.js");

const enc = new TextEncoder();
const sse = (frames) => new Response(new ReadableStream({
  start(c) { for (const f of frames) c.enqueue(enc.encode(f)); c.close(); },
}), { status: 200, headers: { "Content-Type": "text/event-stream" } });
const ROLE = `data: {"id":"x","choices":[{"index":0,"delta":{"role":"assistant"},"finish_reason":null}]}\n\n`;
const CONTENT = (t) => `data: {"id":"x","choices":[{"index":0,"delta":{"content":"${t}"},"finish_reason":null}]}\n\n`;
const DONE = `data: [DONE]\n\n`;

const auth = (k) => (k ? { Authorization: `Bearer ${k}` } : {});
const post = (path, body, k, extra = {}) => new Request(`http://localhost${path}`, {
  method: "POST",
  headers: { "Content-Type": "application/json", ...auth(k), ...extra },
  body: JSON.stringify(body),
});

beforeEach(() => {
  vi.clearAllMocks();
  fx.keys = {
    "sk-open": { id: "o", name: "open", isActive: true, access: { restricted: false, allow: [] } },
    "sk-combo": { id: "c", name: "combo", isActive: true, access: { restricted: true, allow: ["Main"] } },
    "sk-b": { id: "b", name: "b", isActive: true, access: { restricted: true, allow: ["openai/model-b"] } },
    "sk-empty": { id: "e", name: "empty", isActive: true, access: { restricted: true, allow: [] } },
    "sk-media": {
      id: "m", name: "media", isActive: true,
      access: {
        restricted: true,
        allow: ["openai/text-embedding-3-small", "openai/dall-e-3", "openai/tts-1", "openai/whisper-1",
          "xai/grok-imagine-video", "tavily", "openai/gpt-4o", "gemini/gemini-2.5-flash-preview-tts"],
      },
    },
  };
  mocks.getProviderCredentials.mockResolvedValue(null);
  // model-a always fails upstream (500), so a combo of [model-a, model-b] only
  // succeeds by failing over to model-b.
  mocks.handleChatCore.mockImplementation(async ({ modelInfo }) => (modelInfo.model === "model-a"
    ? {
      success: false, status: 500, error: "upstream error",
      response: new Response(JSON.stringify({ error: { message: "upstream error" } }), { status: 500, headers: { "Content-Type": "application/json" } }),
    }
    : { success: true, response: sse([ROLE, CONTENT(`from-${modelInfo.model}`), DONE]) }));
});

const chat = (model, k) => handleChat(post("/v1/chat/completions", { model, stream: true, messages: [{ role: "user", content: "hi" }] }, k));

describe("chat (/v1/chat/completions, /v1/messages, /v1/responses all use handleChat)", () => {
  beforeEach(() => mocks.getProviderCredentials.mockResolvedValue({ connectionId: "conn", connectionName: "mock" }));

  it("unrestricted key reaches the provider for the combo and models", async () => {
    for (const m of ["Main", "openai/model-b"]) {
      expect((await chat(m, "sk-open")).status).toBe(200);
    }
    expect((await chat("openai/model-a", "sk-open")).status).toBe(500); // provider error, not a 403
  });
  it("restricted-to-combo key: combo 200, direct member and unlisted model 403 before any credential lookup", async () => {
    expect((await chat("Main", "sk-combo")).status).toBe(200);
    vi.clearAllMocks();
    for (const m of ["openai/model-a", "openai/model-b", "openai/gpt-4o"]) {
      const r = await chat(m, "sk-combo");
      expect(r.status).toBe(403);
    }
    expect(mocks.getProviderCredentials).not.toHaveBeenCalled();
    expect(mocks.handleChatCore).not.toHaveBeenCalled();
  });
  it("restricted-to-model-B key: B 200; the combo containing B and model A are 403", async () => {
    expect((await chat("openai/model-b", "sk-b")).status).toBe(200);
    vi.clearAllMocks();
    // Bypass check: a per-member check would skip the failing model-a and serve
    // the combo from model-b. The combo itself is not listed, so it is a 403.
    expect((await chat("Main", "sk-b")).status).toBe(403);
    expect((await chat("openai/model-a", "sk-b")).status).toBe(403);
    expect(mocks.handleChatCore).not.toHaveBeenCalled();
  });
  it("empty-list key: 403 on everything", async () => {
    for (const m of ["Main", "openai/model-a", "openai/model-b"]) expect((await chat(m, "sk-empty")).status).toBe(403);
    expect(mocks.handleChatCore).not.toHaveBeenCalled();
  });
  it("restricted key on an allowed combo still fails over from an erroring member to the next", async () => {
    const r = await chat("Main", "sk-combo");
    expect(r.status).toBe(200);
    const text = await r.text();
    expect(text).toContain("from-model-b");
    const tried = mocks.handleChatCore.mock.calls.map(([a]) => a.modelInfo.model);
    expect(tried).toEqual(["model-a", "model-b"]);
  });
  it("bypass check: a restricted key sent as x-goog-api-key on the Gemini-compatible route is still restricted", async () => {
    const res = await geminiRoute.POST(
      new Request("http://localhost/v1beta/models/openai/model-a:generateContent", {
        method: "POST", headers: { "Content-Type": "application/json", "x-goog-api-key": "sk-b" },
        body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }),
      }),
      { params: Promise.resolve({ path: ["openai", "model-a:generateContent"] }) },
    );
    expect(res.status).toBe(403);
    expect(mocks.handleChatCore).not.toHaveBeenCalled();
  });
});

// Each non-chat handler: [name, call(model, key), allowedModel, deniedModel]
const handlers = [
  ["embeddings", (m, k) => handleEmbeddings(post("/v1/embeddings", { model: m, input: "x" }, k)), "openai/text-embedding-3-small", "openai/text-embedding-3-large"],
  ["image", (m, k) => handleImageGeneration(post("/v1/images/generations", { model: m, prompt: "x" }, k)), "openai/dall-e-3", "openai/gpt-image-1"],
  ["tts", (m, k) => handleTts(post("/v1/audio/speech", { model: m, input: "x" }, k)), "openai/tts-1", "openai/tts-1-hd"],
  ["stt", (m, k) => {
    const fd = new FormData();
    fd.set("model", m);
    fd.set("file", new Blob([new Uint8Array(4)], { type: "audio/wav" }), "a.wav");
    return handleStt(new Request("http://localhost/v1/audio/transcriptions", { method: "POST", headers: auth(k), body: fd }));
  }, "openai/whisper-1", "groq/whisper-large-v3"],
  ["video", (m, k) => handleVideoCreate(post("/v1/videos/generations", { model: m, prompt: "x" }, k), "generations"), "xai/grok-imagine-video", "xai/grok-imagine-video-pro"],
  ["search", (m, k) => handleSearch(post("/v1/search", { model: m, query: "x" }, k)), "tavily", "exa"],
  ["fetch", (m, k) => handleFetch(post("/v1/web/fetch", { model: m, url: "https://example.com" }, k)), "tavily", "firecrawl"],
  ["systemone", (m, k) => handleSystemone(post("/v1/systemone", { model: m, state: {}, questions: { q: "?" } }, k)), "openai/gpt-4o", "openai/gpt-4.1"],
  ["gemini-native-tts", (m, k) => geminiRoute.POST(
    new Request(`http://localhost/v1beta/models/${m}:generateContent`, {
      method: "POST", headers: { "Content-Type": "application/json", ...auth(k) },
      body: JSON.stringify({ contents: [{ parts: [{ text: "x" }] }], generationConfig: { responseModalities: ["AUDIO"] } }),
    }),
    { params: Promise.resolve({ path: [`${m}:generateContent`] }) },
  ), "gemini-2.5-flash-preview-tts", "gemini-2.5-pro-preview-tts"],
];

describe.each(handlers)("%s handler is wired", (_name, call, allowed, denied) => {
  it("denies an unlisted model with 403 before any credential lookup", async () => {
    const r = await call(denied, "sk-media");
    expect(r.status).toBe(403);
    expect((await r.json()).error.message).toContain(denied);
    expect(mocks.getProviderCredentials).not.toHaveBeenCalled();
  });
  it("lets a listed model through to the credential lookup", async () => {
    const r = await call(allowed, "sk-media");
    expect(r.status).not.toBe(403);
    expect(mocks.getProviderCredentials).toHaveBeenCalled();
  });
  it("leaves an unrestricted key alone", async () => {
    const r = await call(denied, "sk-open");
    expect(r.status).not.toBe(403);
  });
  it("denies everything for the empty-list key", async () => {
    expect((await call(allowed, "sk-empty")).status).toBe(403);
  });
});

describe("global model availability", () => {
  beforeEach(() => {
    fx.disabled = { openai: ["model-a", "gpt-4o"] };
    fx.aliases = { "blocked-alias": "openai/gpt-4o" };
    mocks.getProviderCredentials.mockResolvedValue({ connectionId: "conn", connectionName: "mock" });
  });
  afterEach(() => {
    fx.disabled = {};
    fx.aliases = {};
    fx.settings = {};
    fx.policyError = false;
    fx.failingModelLookup = null;
    fx.customModels = [];
    fx.connections = [];
    fx.combos.length = 1;
    vi.unstubAllGlobals();
  });

  it.each([
    ["openai/alloy", "gpt-4o-mini-tts"],
    ["openai/tts-1-hd/alloy", "tts-1-hd"],
    ["openrouter/openai/gpt-4o-mini-tts/alloy", "openai/gpt-4o-mini-tts"],
    ["elevenlabs/voice-id", "eleven_flash_v2_5"],
    ["fish-audio/voice-id", "s2.1-pro-free"],
    ["selfhosted-tts/kokoro/af_heart", "kokoro"],
    ["ollama-local/zoey", "phonon:multilingual"],
    ["google-tts/", "en"],
    ["edge-tts/", "vi-VN-HoaiMyNeural"],
  ])("blocks the actual speech model selected by %s", async (target, disabledModel) => {
    const [provider] = target.split("/");
    fx.disabled = { [provider]: [disabledModel] };
    const fetchUpstream = vi.fn(async () => new Response("Unexpected dispatch", { status: 502 }));
    vi.stubGlobal("fetch", fetchUpstream);
    const response = await handleTts(post("/v1/audio/speech", { model: target, input: "hi" }));
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: "model_disabled" } });
    expect(mocks.getProviderCredentials).not.toHaveBeenCalled();
    expect(fetchUpstream).not.toHaveBeenCalled();
  });

  it("skips a banned default speech model in a combo and sends only the enabled model", async () => {
    fx.disabled = { openai: ["gpt-4o-mini-tts"] };
    fx.combos.push({ name: "Speech", kind: "tts", models: ["openai/alloy", "openai/tts-1/alloy"] });
    mocks.getProviderCredentials.mockResolvedValue({ connectionId: "conn", apiKey: "test" });
    const sent = [];
    vi.stubGlobal("fetch", async (_url, init) => {
      sent.push(JSON.parse(init.body).model);
      return new Response(new Uint8Array([1]), { headers: { "content-type": "audio/mpeg" } });
    });
    const response = await handleTts(post("/v1/audio/speech", { model: "Speech", input: "hi" }));
    expect(response.status).toBe(200);
    expect(sent).toEqual(["tts-1"]);
  });

  it("does not use a disabled Ollama speech fallback", async () => {
    fx.disabled = { "ollama-local": ["phonon:latest"] };
    const sent = [];
    vi.stubGlobal("fetch", async (url, init) => {
      if (url.endsWith("/api/tags")) return Response.json({ models: [{ name: "phonon:latest" }] });
      sent.push(JSON.parse(init.body).model);
      return Response.json({ error: "Model not found" }, { status: 404 });
    });
    const response = await handleTts(post("/v1/audio/speech", { model: "ollama-local/phonon:multilingual", input: "hi" }));
    expect(sent).toEqual(["phonon:multilingual"]);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: "model_disabled" } });
  });

  it.each(["codex/gpt-6-sol-image", "codex/gpt-image-2"])("blocks a disabled Codex Responses host for %s", async (target) => {
    fx.disabled = { codex: ["gpt-6-sol"] };
    const response = await handleImageGeneration(post("/v1/images/generations", { model: target, prompt: "hi", size: "1024x1024" }));
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: "model_disabled" } });
    expect(mocks.getProviderCredentials).not.toHaveBeenCalled();
  });

  it("skips a disabled Codex Responses host in an image combo", async () => {
    fx.disabled = { codex: ["gpt-6-sol"] };
    fx.combos.push({ name: "Images", kind: "image", models: ["codex/gpt-6-sol-image"] });
    const response = await handleImageGeneration(post("/v1/images/generations", { model: "Images", prompt: "hi" }));
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: "model_disabled" } });
    expect(mocks.getProviderCredentials).not.toHaveBeenCalled();
  });

  it("checks the fallback Codex host without locking the account", async () => {
    fx.disabled = { codex: ["gpt-5.6-terra"] };
    const sent = [];
    vi.stubGlobal("fetch", async (_url, init) => {
      sent.push(JSON.parse(init.body).model);
      return Response.json({ error: { message: "model is not supported when using Codex" } }, { status: 400 });
    });
    const response = await handleImageGeneration(post("/v1/images/generations", { model: "codex/gpt-image-2", prompt: "hi", size: "1024x1024" }));
    expect(sent).toEqual(["gpt-6-sol"]);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: "model_disabled" } });
    const { markAccountUnavailable } = await import("@/sse/services/auth.js");
    expect(markAccountUnavailable).not.toHaveBeenCalled();
  });

  it.each([false, true])("keeps image combo fallback and model_disabled semantics (next member: %s)", async (hasNext) => {
    fx.disabled = { codex: ["gpt-5.6-terra"] };
    const models = ["codex/gpt-image-2"];
    if (hasNext) models.push("openai/gpt-image-1");
    fx.combos.push({ name: "Images", kind: "image", models });
    const sent = [];
    vi.stubGlobal("fetch", async (_url, init) => {
      const { model } = JSON.parse(init.body);
      sent.push(model);
      if (model === "gpt-6-sol") {
        return Response.json({ error: { message: "model is not supported when using Codex" } }, { status: 400 });
      }
      return Response.json({ created: 1, data: [{ b64_json: "YQ==" }] });
    });
    const response = await handleImageGeneration(post("/v1/images/generations", { model: "Images", prompt: "hi", size: "1024x1024" }));
    expect(sent).toEqual(hasNext ? ["gpt-6-sol", "gpt-image-1"] : ["gpt-6-sol"]);
    expect(response.status).toBe(hasNext ? 200 : 403);
    if (!hasNext) expect(await response.json()).toMatchObject({ error: { code: "model_disabled" } });
  });

  it("keeps native Codex image generation available when only the Responses host is disabled", async () => {
    fx.disabled = { codex: ["gpt-6-sol"] };
    const sent = [];
    vi.stubGlobal("fetch", async (_url, init) => {
      sent.push(JSON.parse(init.body).model);
      return Response.json({ created: 1, data: [{ b64_json: "YQ==" }] });
    });
    const response = await handleImageGeneration(post("/v1/images/generations", { model: "codex/gpt-image-2", prompt: "hi" }));
    expect(response.status).toBe(200);
    expect(sent).toEqual(["gpt-image-2"]);
  });

  it.each(["openai/gpt-4o", "blocked-alias", "openai/gpt-4o[1m]"])("blocks %s before account selection", async (model) => {
    const response = await chat(model, "sk-open");
    expect(response.status).toBe(403);
    expect((await response.json()).error.code).toBe("model_disabled");
    expect(mocks.getProviderCredentials).not.toHaveBeenCalled();
  });

  it("blocks a provider wildcard before direct or combo dispatch", async () => {
    fx.disabled = { openai: ["*"] };
    for (const target of ["openai/model-b", "Main"]) {
      expect((await chat(target, "sk-open")).status).toBe(403);
    }
    expect(mocks.getProviderCredentials).not.toHaveBeenCalled();
  });

  it("skips disabled nested and direct members", async () => {
    fx.combos.push({ name: "Inner", models: ["openai/model-a"] }, { name: "Outer", models: ["Inner", "openai/model-a", "openai/model-b"] });
    expect((await chat("Outer", "sk-open")).status).toBe(200);
    expect(mocks.handleChatCore.mock.calls.map(([a]) => a.modelInfo.model)).toEqual(["model-b"]);
  });

  it("omits disabled custom entries from the fallback catalog", async () => {
    fx.customModels = [{ providerAlias: "openai", id: "model-a", type: "llm" }];
    const response = await modelsRoute.GET(new Request("http://localhost/v1/models"));
    expect((await response.json()).data.map(({ id }) => id)).not.toContain("openai/model-a");
  });

  it("omits disabled web provider models from discovery", async () => {
    fx.connections = [{ provider: "tavily", isActive: true }];
    fx.disabled = { tavily: ["search"] };
    const models = await modelsRoute.buildModelsList(["webSearch"]);
    expect(models.map(({ id }) => id)).not.toContain("tavily/search");
  });

  it("blocks a disabled default model behind chat-backed search", async () => {
    fx.disabled = { openai: ["gpt-4o-mini"] };
    mocks.getProviderCredentials.mockResolvedValue(null);
    const response = await handleSearch(post("/v1/search", { model: "openai/search", query: "example" }, "sk-open"));
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: "model_disabled" } });
    expect(mocks.getProviderCredentials).not.toHaveBeenCalled();
  });

  it("reports a fully disabled web combo before account selection", async () => {
    fx.disabled = { tavily: ["search"], exa: ["search"] };
    fx.combos.push({ name: "Web", kind: "webSearch", models: ["tavily/search", "exa/search"] });
    const response = await handleSearch(post("/v1/search", { model: "Web", query: "example" }, "sk-open"));
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: "model_disabled" } });
    expect(mocks.getProviderCredentials).not.toHaveBeenCalled();
  });

  it.each([
    ["image", "image", "dall-e-3", "gpt-image-1"],
    ["tts", "tts", "tts-1", "tts-1-hd"],
  ])("reports a fully disabled %s combo as model_disabled", async (handler, kind, first, second) => {
    fx.disabled = { openai: [first, second] };
    fx.combos.push({ name: "Media", kind, models: [`openai/${first}`, `openai/${second}`] });
    const [, call] = handlers.find(([name]) => name === handler);
    const response = await call("Media", "sk-open");
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: "model_disabled" } });
    expect(mocks.getProviderCredentials).not.toHaveBeenCalled();
  });

  it("checks the explicit model in a multipart video request", async () => {
    fx.disabled = { xai: ["grok-imagine-video"] };
    mocks.getProviderCredentials.mockResolvedValue(null);
    const body = new FormData();
    body.set("model", "grok-imagine-video");
    body.set("prompt", "example");
    const response = await handleVideoCreate(new Request("http://localhost/v1/videos/edits", { method: "POST", body }), "edits");
    expect(response.status).toBe(403);
    expect((await response.json()).error.code).toBe("model_disabled");
  });

  it.each(["xai/grok-imagine-video", "video-alias"])(
    "forwards the normalized multipart video target %s for a restricted key",
    async (target) => {
      fx.disabled = { xai: ["grok-imagine-video-pro"] };
      fx.aliases = { "video-alias": "xai/grok-imagine-video" };
      const fetchUpstream = vi.fn(async () => Response.json({ request_id: "video-job" }));
      vi.stubGlobal("fetch", fetchUpstream);
      const form = new FormData();
      const fileBytes = new Uint8Array([0, 1, 13, 10, 255]);
      form.set("model", target);
      form.set("prompt", "edit this");
      form.set("video", new Blob([fileBytes], { type: "video/mp4" }), "input.mp4");
      const request = new Request("http://localhost/v1/videos/edits", {
        method: "POST", headers: auth("sk-media"), body: form,
      });
      const response = await handleVideoCreate(request, "edits");

      expect(response.status).toBe(200);
      expect(fetchUpstream).toHaveBeenCalledTimes(1);
      const [url, { body, headers }] = fetchUpstream.mock.calls[0];
      expect(url).toBe("https://api.x.ai/v1/videos/edits");
      const forwarded = await new Response(body, { headers }).formData();
      expect(forwarded.getAll("model")).toEqual(["grok-imagine-video"]);
      expect(forwarded.get("prompt")).toBe("edit this");
      const file = forwarded.get("video");
      expect(file.name).toBe("input.mp4");
      expect(file.type).toBe("video/mp4");
      expect(new Uint8Array(await file.arrayBuffer())).toEqual(fileBytes);
    },
  );

  it("rejects a disabled provider-qualified multipart video model", async () => {
    fx.disabled = { xai: ["grok-imagine-video"] };
    const body = new FormData();
    body.set("model", "xai/grok-imagine-video");
    const response = await handleVideoCreate(new Request("http://localhost/v1/videos/edits", {
      method: "POST", headers: auth("sk-media"), body,
    }), "edits");
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: "model_disabled" } });
    expect(mocks.getProviderCredentials).not.toHaveBeenCalled();
  });

  it.each(["openai/model-b", "Main"])("returns 503 if capacity adapter lookup fails for %s", async (model) => {
    fx.settings = { capacityAdapter: { vision: { models: ["gpt-4o"] } } };
    fx.failingModelLookup = "gpt-4o";
    const response = await handleChat(post("/v1/chat/completions", {
      model,
      messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,AA==" } }] }],
    }, "sk-open"));
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain("private DB path");
    expect(mocks.getProviderCredentials).not.toHaveBeenCalled();
    expect(mocks.handleChatCore).not.toHaveBeenCalled();
  });

  it.each([["sk-media", 403], ["sk-open", 400]])("does not dispatch ambiguous multipart video for %s", async (key, status) => {
    fx.disabled = { xai: ["grok-imagine-video-pro"] };
    const body = new FormData();
    body.append("model", "xai/grok-imagine-video");
    body.append("model", "xai/grok-imagine-video-pro");
    const response = await handleVideoCreate(new Request("http://localhost/v1/videos/edits", {
      method: "POST", headers: auth(key), body,
    }), "edits");
    expect(response.status).toBe(status);
    expect(mocks.getProviderCredentials).not.toHaveBeenCalled();
  });

  it("returns 503 if fusion judge lookup fails before dispatch", async () => {
    fx.settings = { comboStrategies: { Main: { fallbackStrategy: "fusion", judgeModel: "judge-alias" } } };
    fx.failingModelLookup = "judge-alias";
    const response = await chat("Main", "sk-open");
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain("private DB path");
    expect(mocks.getProviderCredentials).not.toHaveBeenCalled();
    expect(mocks.handleChatCore).not.toHaveBeenCalled();
  });

  it("returns 403 for an all-disabled combo", async () => {
    fx.disabled.openai.push("model-b");
    expect((await chat("Main", "sk-open")).status).toBe(403);
    expect(mocks.getProviderCredentials).not.toHaveBeenCalled();
  });

  it("fails closed without exposing storage errors", async () => {
    fx.policyError = true;
    const response = await chat("openai/model-b", "sk-open");
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain("private DB path");
    expect(mocks.getProviderCredentials).not.toHaveBeenCalled();
  });

  it.each(handlers)("blocks disabled %s through an unrestricted key", async (name, call, allowed) => {
    const [provider, model] = name === "gemini-native-tts" ? ["gemini", allowed] : allowed.split("/");
    fx.disabled = { [provider]: [model || name] };
    mocks.getProviderCredentials.mockResolvedValue(null);
    const response = await call(allowed, "sk-open");
    expect(response.status).toBe(403);
    expect((await response.json()).error.code).toBe("model_disabled");
    expect(mocks.getProviderCredentials).not.toHaveBeenCalled();
  });
});

describe("video: a body without a readable model is denied for restricted keys", () => {
  it("multipart / no model -> 403 for restricted, untouched for unrestricted", async () => {
    const noModel = (k) => handleVideoCreate(post("/v1/videos/generations", { prompt: "x" }, k), "generations");
    expect((await noModel("sk-media")).status).toBe(403);
    expect((await noModel("sk-open")).status).not.toBe(403);
  });
});

describe("/v1/models routes filter by key", () => {
  const list = async (k) => (await (await modelsRoute.GET(new Request("http://localhost/v1/models", { headers: auth(k) }))).json()).data.map((m) => m.id);

  it("unrestricted sees the full catalog; restricted keys see only their entries", async () => {
    const all = await list("sk-open");
    expect(all).toContain("Main");
    const someModel = all.find((id) => id.startsWith("openai/"));
    expect(someModel).toBeTruthy();
    fx.keys["sk-mix"] = { id: "x", name: "mix", isActive: true, access: { restricted: true, allow: ["Main", someModel.toUpperCase()] } };
    expect(await list("sk-mix")).toEqual(["Main", someModel]);
    expect(await list("sk-combo")).toEqual(["Main"]);
    expect(await list("sk-empty")).toEqual([]);
    expect(await list(null)).toEqual(all); // no key: unchanged (middleware governs remote access)
  });
  it("/v1/models/{kind} and single-model lookup are filtered too", async () => {
    const kind = async (k, path) => modelsKindRoute.GET(new Request(`http://localhost/v1/models/${path.join("/")}`, { headers: auth(k) }), { params: Promise.resolve({ model: path }) });
    const emb = await (await kind("sk-open", ["embedding"])).json();
    expect(emb.data.length).toBeGreaterThan(0);
    expect((await (await kind("sk-empty", ["embedding"])).json()).data).toEqual([]);
    const all = (await (await modelsRoute.GET(new Request("http://localhost/v1/models"))).json()).data;
    const one = all.find((m) => m.owned_by !== "combo").id;
    expect((await kind("sk-open", one.split("/"))).status).toBe(200);
    expect((await kind("sk-empty", one.split("/"))).status).toBe(404);
  });
});
