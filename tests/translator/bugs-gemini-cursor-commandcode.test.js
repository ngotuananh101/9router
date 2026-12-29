// OpenAI → Gemini / Cursor / CommandCode request translation.
import { describe, it, expect } from "vitest";
import "./registerAll.js";
import { decodeMessage } from "../../open-sse/utils/cursorProtobuf.js";
import { buildAgentRunFrame, isAgentCapableRequest } from "../../open-sse/executors/cursor.js";
import { translateRequest } from "../../open-sse/translator/index.js";
import { FORMATS } from "../../open-sse/translator/formats.js";

const O2G = (body) => translateRequest(FORMATS.OPENAI, FORMATS.GEMINI, "m", body, true, null, "gemini");
const O2C = (body) => translateRequest(FORMATS.OPENAI, FORMATS.CURSOR, "m", body, true, null, "cursor");
const O2CC = (body) => translateRequest(FORMATS.OPENAI, FORMATS.COMMANDCODE, "m", body, true, null, "commandcode");

describe("OpenAI → Gemini", () => {
  it("multiple system messages are all kept", () => {
    const out = O2G({
      messages: [
        { role: "system", content: "RULE_ONE" },
        { role: "system", content: "RULE_TWO" },
        { role: "user", content: "hi" },
      ],
    });
    expect(out.systemInstruction.parts).toEqual([{ text: "RULE_ONE" }, { text: "RULE_TWO" }]);
  });
});

describe("OpenAI → Cursor", () => {
  const child = (message, field) => decodeMessage(message.get(field)[0].value);

  it("image content is preserved", () => {
    const out = O2C({
      messages: [{ role: "user", content: [
        { type: "text", text: "look" },
        { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
      ] }],
    });
    expect(isAgentCapableRequest(out)).toBe(true);
    const frame = buildAgentRunFrame(out.messages, "m");
    const run = child(decodeMessage(frame.subarray(5)), 1);
    const message = child(child(child(run, 2), 1), 1);
    expect(Buffer.from(message.get(1)[0].value).toString()).toBe("look");
    const image = child(child(message, 3), 1);
    expect(Buffer.from(image.get(7)[0].value).toString()).toBe("image/png");
    expect(Buffer.from(image.get(8)[0].value).toString("base64")).toBe("AAAA");
  });

  it("encodes multiple images without text and ignores malformed entries", () => {
    const out = O2C({ messages: [{ role: "user", content: [
      { type: "image_url", image_url: "data:image/png;base64,QUJD" },
      { type: "image_url", image_url: "data:image/jpeg;base64,REVG" },
    ] }] });
    expect(out.max_tokens).toBeUndefined();
    out.messages[0].images.push(null, { mimeType: "image/png", base64: 3 });
    const frame = buildAgentRunFrame(out.messages, "m");
    const run = child(decodeMessage(frame.subarray(5)), 1);
    expect(child(run, 9).has(3)).toBe(false);
    const context = child(child(child(child(run, 2), 1), 1), 3);
    const images = context.get(1).map(entry => decodeMessage(entry.value));
    expect(images.map(image => Buffer.from(image.get(8)[0].value).toString())).toEqual(["ABC", "DEF"]);
  });

  it("respects client max_tokens alongside reasoning effort", () => {
    const out = O2C({ max_tokens: 200, messages: [{ role: "user", content: "hi" }] });
    expect(out.max_tokens).toBe(200);
    const frame = buildAgentRunFrame(out.messages, "m", [], "high", out.max_tokens);
    const run = child(decodeMessage(frame.subarray(5)), 1);
    const parameters = child(run, 9).get(3).map(entry => {
      const parameter = decodeMessage(entry.value);
      return [1, 2].map(field => Buffer.from(parameter.get(field)[0].value).toString());
    });
    expect(parameters).toEqual([["effort", "high"], ["max_tokens", "200"]]);
  });
});

describe("OpenAI → CommandCode", () => {
  it("malformed tool arguments are not silently emptied", () => {
    const out = O2CC({
      messages: [
        { role: "user", content: "go" },
        { role: "assistant", content: "", tool_calls: [
          { id: "c1", type: "function", function: { name: "f", arguments: "{bad" } },
        ] },
        { role: "tool", tool_call_id: "c1", content: "r" },
      ],
    });
    const asst = out.params.messages.find((m) => m.role === "assistant");
    const call = asst.content.find((b) => b.type === "tool-call");
    expect(Object.keys(call.input).length, "arguments preserved").toBeGreaterThan(0);
  });

  it("image content is preserved as native CommandCode image blocks", () => {
    const out = O2CC({
      messages: [{ role: "user", content: [
        { type: "text", text: "look" },
        { type: "image_url", image_url: { url: "data:image/png;base64,BBBB" } },
      ] }],
    });
    expect(JSON.stringify(out)).toContain("BBBB");
    expect(JSON.stringify(out)).not.toContain("[image omitted]");
    expect(out.params.messages[0].content).toEqual([
      { type: "text", text: "look" },
      { type: "image", image: "data:image/png;base64,BBBB", mimeType: "image/png", mediaType: "image/png" },
    ]);
  });
});
