// OpenAI → Kiro (AWS CodeWhisperer) request translation.
import { describe, it, expect, vi } from "vitest";
import "./registerAll.js";
import { prefetchRemoteImages } from "../../open-sse/translator/concerns/prefetch.js";
vi.mock("../../open-sse/translator/concerns/image.js", async (original) => ({
  ...await original(),
  fetchImageAsBase64: vi.fn(async () => ({ mimeType: "image/png", url: "data:image/png;base64,QUJD" })),
}));
import { translateRequest } from "../../open-sse/translator/index.js";
import { FORMATS } from "../../open-sse/translator/formats.js";

const O2K = (body) => translateRequest(FORMATS.OPENAI, FORMATS.KIRO, "m", body, true, null, "kiro");
const R2K = (model, body) => translateRequest(
  FORMATS.OPENAI_RESPONSES,
  FORMATS.KIRO,
  model,
  body,
  true,
  null,
  "kiro"
);

describe("OpenAI → Kiro", () => {
  it.each([
    ["high", "gpt-5.6-sol"],
    ["medium", "gpt-5.6-terra"],
    ["low", "gpt-5.6-luna"],
  ])("preserves Responses reasoning.effort %s through the full Kiro route", (effort, model) => {
    const out = R2K(model, {
      input: "Use the requested effort",
      reasoning: { effort },
    });

    expect(out.additionalModelRequestFields).toEqual({
      reasoning: { effort },
    });
    expect(out.systemPrompt || "").not.toContain("<thinking_mode>");
    expect(out.systemPrompt || "").not.toContain("<max_thinking_length>");
  });

  // openai-to-kiro.js — safeJSONParse guards bad tool-call JSON (fixed in PR #1582)
  it("malformed tool arguments do not throw the whole request", () => {
    expect(() =>
      O2K({
        messages: [
          { role: "user", content: "go" },
          { role: "assistant", content: "", tool_calls: [
            { id: "c1", type: "function", function: { name: "f", arguments: "{not json" } },
          ] },
          { role: "tool", tool_call_id: "c1", content: "r" },
        ],
      })
    ).not.toThrow();
  });

  it("respects client max_tokens", () => {
    const out = O2K({ max_tokens: 100, messages: [{ role: "user", content: "hi" }] });
    expect(out.inferenceConfig?.maxTokens, "client max_tokens ignored").toBe(100);
  });

  it.each(["https://x.com/p.png", { url: "https://x.com/p.png" }])("embeds prefetched remote image %j", async (image_url) => {
    const body = {
      messages: [{ role: "user", content: [
        { type: "text", text: "see" },
        { type: "image_url", image_url },
      ] }],
    };
    expect(await prefetchRemoteImages(body, FORMATS.OPENAI, FORMATS.KIRO)).toBe(1);
    const msg = O2K(body).conversationState.currentMessage.userInputMessage;
    expect(msg.content).not.toContain("[Image:");
    expect(msg.images).toEqual([{ format: "png", source: { bytes: "QUJD" } }]);
  });
});
