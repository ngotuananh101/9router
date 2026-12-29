// Run the public Next route, SSE handler and embedding adapter together.
// Stub storage, account selection and upstream HTTP at their boundaries.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OPTIONS, POST } from "@/app/api/v1/embeddings/route.js";
import { getProviderCredentials, markAccountUnavailable, clearAccountError } from "@/sse/services/auth.js";
import { enforceKeyAccessResolved } from "@/sse/services/keyAccess.js";
import { getSettings } from "@/lib/localDb";

vi.mock("@/lib/localDb", () => ({
  getSettings: vi.fn(async () => ({ requireApiKey: true })),
  validateApiKey: async (key) => key === "fixture-client",
}));
vi.mock("@/sse/services/auth.js", async (importOriginal) => ({
  ...await importOriginal(),
  getProviderCredentials: vi.fn(),
  clearAccountError: vi.fn(),
  markAccountUnavailable: vi.fn(),
}));
vi.mock("@/sse/services/model.js", () => ({
  getModelInfo: async (id) => id === "alias" ? { provider: "openai", model: "text-embedding-3-small" } : {},
}));
vi.mock("@/sse/services/keyAccess.js", () => ({
  getKeyAccessContext: async () => ({}),
  enforceKeyAccessResolved: vi.fn(),
}));
vi.mock("@/sse/services/modelAvailability.js", () => ({ enforceModelAvailability: async () => null }));
vi.mock("@/sse/services/tokenRefresh.js", () => ({ checkAndRefreshToken: async (_, account) => account }));
vi.mock("@/lib/usageDb.js", () => ({ saveRequestUsage: vi.fn(async () => {}) }));
vi.mock("open-sse/executors/index.js", () => ({ getExecutor: () => ({}) }));
vi.mock("open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: vi.fn() }));

const valid = { model: "alias", input: "hello" };
const account = { connectionId: "a", apiKey: "fixture-provider" };
const data = [{ index: 0, object: "embedding", embedding: [0.1, 0.2] }];
const upstream = vi.fn();

function post(body = valid, headers = { Authorization: "Bearer fixture-client" }) {
  return POST(new Request("http://localhost/v1/embeddings", {
    method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body),
  }));
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("fetch", upstream);
  upstream.mockImplementation(async () => Response.json({ data }));
  getProviderCredentials.mockResolvedValue(account);
  markAccountUnavailable.mockResolvedValue({ shouldFallback: false });
});
afterEach(() => vi.unstubAllGlobals());

describe("/v1/embeddings", () => {
  it("answers preflight without authentication or an upstream request", async () => {
    const res = await OPTIONS();
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(res.headers.get("access-control-allow-methods")).toContain("POST");
    expect(await res.text()).toBe("");
    expect(upstream).not.toHaveBeenCalled();
  });

  it.each([{}, { Authorization: "Basic fixture-client" }, { Authorization: "Bearer invalid" },
    { "x-api-key": "invalid" }])("rejects missing or invalid auth %j", async (headers) => {
    const res = await post(valid, headers);
    expect(res.status).toBe(401);
    expect((await res.json()).error.message).toMatch(/missing|invalid/i);
    expect(getProviderCredentials).not.toHaveBeenCalled();
  });

  it("permits a local request when the key requirement is disabled", async () => {
    getSettings.mockResolvedValueOnce({ requireApiKey: false });
    expect((await post(valid, {})).status).toBe(200);
  });

  it("accepts x-api-key", async () => {
    expect((await post(valid, { "x-api-key": "fixture-client" })).status).toBe(200);
  });

  it("checks access to the resolved model before selecting an account", async () => {
    enforceKeyAccessResolved.mockResolvedValueOnce(new Response(null, { status: 403 }));
    expect((await post()).status).toBe(403);
    expect(enforceKeyAccessResolved).toHaveBeenCalledWith({}, "alias", "openai", "text-embedding-3-small");
    expect(getProviderCredentials).not.toHaveBeenCalled();
  });

  it.each([
    ["{", /invalid JSON/i], [{ input: "hi" }, /missing model/i], [{ model: "alias" }, /input/i],
    [{ ...valid, model: "unknown" }, /invalid model/i], [{ ...valid, input: 12 }, /string or array/i],
  ])("validates %j", async (body, message) => {
    const res = await post(body);
    expect(res.status).toBe(400);
    expect((await res.json()).error.message).toMatch(message);
    expect(upstream).not.toHaveBeenCalled();
  });

  it.each(["hello", ["hello", "world"]].map(input => ({ input })))("embeds $input via the resolved provider", async ({ input }) => {
    const res = await post({ ...valid, input });
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect((await res.json()).data).toEqual(data);
    const [url, init] = upstream.mock.calls[0];
    expect(url).toBe("https://api.openai.com/v1/embeddings");
    expect(JSON.parse(init.body)).toMatchObject({ model: "text-embedding-3-small", input });
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer fixture-provider");
    expect(clearAccountError).toHaveBeenCalledWith("a", account, "text-embedding-3-small");
  });

  it("reports an unconfigured provider", async () => {
    getProviderCredentials.mockResolvedValueOnce(null);
    const res = await post();
    expect(res.status).toBe(400);
    expect((await res.json()).error.message).toContain("No credentials");
    expect(upstream).not.toHaveBeenCalled();
  });

  it("sends Retry-After when all accounts are cooling down", async () => {
    getProviderCredentials.mockResolvedValueOnce({ allRateLimited: true, retryAfter: Date.now() + 60000, retryAfterHuman: "1m" });
    const res = await post();
    expect(res.status).toBe(503);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("returns the provider error when fallback is disallowed", async () => {
    upstream.mockResolvedValueOnce(Response.json({ error: { message: "bad dimensions" } }, { status: 400 }));
    const res = await post();
    expect(res.status).toBe(400);
    expect((await res.json()).error.message).toContain("bad dimensions");
    expect(upstream).toHaveBeenCalledOnce();
  });

  it.each([true, false])("excludes the throttled account, second account available=%s", async (available) => {
    upstream.mockResolvedValueOnce(Response.json({ error: { message: "slow down" } }, { status: 429 }));
    markAccountUnavailable.mockResolvedValueOnce({ shouldFallback: true });
    getProviderCredentials.mockResolvedValueOnce(account).mockResolvedValueOnce(available ? { ...account, connectionId: "b" } : null);
    const res = await post();
    expect(res.status).toBe(available ? 200 : 429);
    expect(getProviderCredentials).toHaveBeenNthCalledWith(2, "openai", new Set(["a"]), "text-embedding-3-small");
    expect(upstream).toHaveBeenCalledTimes(available ? 2 : 1);
    if (!available) expect((await res.json()).error.message).toContain("slow down");
  });
});
