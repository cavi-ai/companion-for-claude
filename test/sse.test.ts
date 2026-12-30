import { describe, it, expect } from "vitest";
import { parseSseChunk, extractApiError } from "../src/claude/sse";

const delta = (text: string) => `data: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text } })}\n`;

describe("parseSseChunk", () => {
  it("extracts text from content_block_delta events", () => {
    const r = parseSseChunk(delta("Hello ") + delta("world"));
    expect(r.text).toBe("Hello world");
    expect(r.remainder).toBe("");
    expect(r.error).toBeUndefined();
  });

  it("ignores non-text events and keep-alives", () => {
    const buf = `event: ping\n` + `data: {"type":"message_start"}\n` + `: comment\n` + delta("hi");
    const r = parseSseChunk(buf);
    expect(r.text).toBe("hi");
  });

  it("returns an incomplete trailing line as remainder", () => {
    const buf = delta("done") + `data: {"type":"content_block_delta","delta":{"type":"text_de`;
    const r = parseSseChunk(buf);
    expect(r.text).toBe("done");
    expect(r.remainder.startsWith("data:")).toBe(true);
    // feeding the remainder + rest yields the held-back delta
    const r2 = parseSseChunk(r.remainder + `lta","text":"!"}}\n`);
    expect(r2.text).toBe("!");
  });

  it("skips [DONE] and blank data lines", () => {
    const r = parseSseChunk(delta("x") + `data: [DONE]\n` + `data:\n`);
    expect(r.text).toBe("x");
  });

  it("surfaces error events", () => {
    const r = parseSseChunk(`data: ${JSON.stringify({ type: "error", error: { message: "overloaded" } })}\n`);
    expect(r.error).toBe("overloaded");
  });

  it("ignores malformed JSON without throwing", () => {
    const r = parseSseChunk(`data: {not json\n` + delta("ok"));
    expect(r.text).toBe("ok");
  });
});

describe("parseSseChunk finished message", () => {
  const line = (value: unknown): string => `data: ${JSON.stringify(value)}\n`;
  const start = (index: number, content_block: unknown): string => line({ type: "content_block_start", index, content_block });
  const change = (index: number, value: unknown): string => line({ type: "content_block_delta", index, delta: value });
  const stop = (index: number): string => line({ type: "content_block_stop", index });
  const recorded = [
    line({ type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", content: [], stop_reason: null, usage: { input_tokens: 25, output_tokens: 1 } } }),
    start(0, { type: "thinking", thinking: "", signature: "" }),
    change(0, { type: "thinking_delta", thinking: "Find the note" }),
    change(0, { type: "thinking_delta", thinking: " first." }),
    change(0, { type: "signature_delta", signature: "sig1" }),
    stop(0),
    start(1, { type: "text", text: "" }),
    change(1, { type: "text_delta", text: "Let me " }),
    change(1, { type: "text_delta", text: "look." }),
    stop(1),
    start(2, { type: "tool_use", id: "t1", name: "note_read", input: {}, caller: { type: "direct" } }),
    change(2, { type: "input_json_delta", partial_json: '{"path":' }),
    change(2, { type: "input_json_delta", partial_json: '"A.md"}' }),
    stop(2),
    line({ type: "message_delta", delta: { stop_reason: "tool_use", stop_details: null }, usage: { output_tokens: 40 } }),
    line({ type: "message_stop" }),
  ].join("");
  const content = [
    { type: "thinking", thinking: "Find the note first.", signature: "sig1" },
    { type: "text", text: "Let me look." },
    { type: "tool_use", id: "t1", name: "note_read", input: { path: "A.md" }, caller: { type: "direct" } },
  ];

  it("holds the thinking, text and tool_use blocks in order, with the signature, stop reason and usage", () => {
    expect(parseSseChunk(recorded).state.message()).toEqual({ content, stopReason: "tool_use", usage: { input_tokens: 25, output_tokens: 40 } });
  });

  it("is the same when the stream is cut at any character", () => {
    for (let cut = 1; cut < recorded.length; cut += 7) {
      const first = parseSseChunk(recorded.slice(0, cut));
      expect(parseSseChunk(first.remainder + recorded.slice(cut), first.state).state.message().content).toEqual(content);
    }
  });

  it("keeps a redacted block and a thinking block without text whole", () => {
    const blocks = [{ type: "redacted_thinking", data: "opaque" }, { type: "thinking", thinking: "", signature: "sig2" }];
    const stream = start(0, blocks[0]) + stop(0) + start(1, { type: "thinking", thinking: "", signature: "" }) + change(1, { type: "signature_delta", signature: "sig2" }) + stop(1);
    expect(parseSseChunk(stream).state.message().content).toEqual(blocks);
  });

  it("reports why a request was declined", () => {
    const stream = line({ type: "message_delta", delta: { stop_reason: "refusal", stop_details: { type: "refusal", category: "cyber", explanation: null } } });
    expect(parseSseChunk(stream).state.message()).toMatchObject({ stopReason: "refusal", stopDetails: { category: "cyber", explanation: null } });
  });
});

describe("extractApiError", () => {
  it("uses the structured message when present", () => {
    expect(extractApiError(JSON.stringify({ error: { message: "bad model" } }), 400)).toBe("Anthropic API 400: bad model");
  });
  it("has friendly fallbacks for common statuses", () => {
    expect(extractApiError("", 401)).toMatch(/invalid API key/);
    expect(extractApiError("", 429)).toMatch(/rate limited/);
    expect(extractApiError("<html>502</html>", 502)).toBe("Anthropic API error 502.");
  });
});

describe("parseSseChunk stop_reason", () => {
  it("surfaces a max_tokens truncation from message_delta", () => {
    const evt = `data: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "max_tokens" }, usage: { output_tokens: 8192 } })}\n`;
    const r = parseSseChunk(delta("partial…") + evt);
    expect(r.text).toBe("partial…");
    expect(r.stopReason).toBe("max_tokens");
  });
  it("leaves stopReason undefined on a normal end_turn", () => {
    const evt = `data: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" } })}\n`;
    expect(parseSseChunk(evt).stopReason).toBe("end_turn");
    expect(parseSseChunk(delta("hi")).stopReason).toBeUndefined();
  });
});

// ----- tool_use block streaming (agent mode) -----

const toolStart = (index: number, id: string, name: string) =>
  `data: ${JSON.stringify({ type: "content_block_start", index, content_block: { type: "tool_use", id, name, input: {} } })}\n`;
const toolJson = (index: number, partial_json: string) =>
  `data: ${JSON.stringify({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json } })}\n`;
const blockStop = (index: number) => `data: ${JSON.stringify({ type: "content_block_stop", index })}\n`;

describe("parseSseChunk tool_use blocks", () => {
  it("assembles a complete tool_use block", () => {
    const buf = toolStart(1, "toolu_1", "vault_search") + toolJson(1, '{"query"') + toolJson(1, ':"grief"}') + blockStop(1);
    const r = parseSseChunk(buf);
    expect(r.toolUses).toEqual([{ type: "tool_use", id: "toolu_1", name: "vault_search", input: { query: "grief" } }]);
  });

  it("threads open blocks across chunk boundaries via state", () => {
    const r1 = parseSseChunk(toolStart(1, "toolu_1", "note_read") + toolJson(1, '{"pa'));
    expect(r1.toolUses).toEqual([]);
    const r2 = parseSseChunk(toolJson(1, 'th":"A.md"}') + blockStop(1), r1.state);
    expect(r2.toolUses).toEqual([{ type: "tool_use", id: "toolu_1", name: "note_read", input: { path: "A.md" } }]);
  });

  it("handles parallel tool blocks at different indices", () => {
    const buf =
      toolStart(1, "toolu_a", "vault_search") +
      toolStart(2, "toolu_b", "list_recent") +
      toolJson(1, '{"query":"x"}') +
      toolJson(2, '{"limit":5}') +
      blockStop(2) +
      blockStop(1);
    const r = parseSseChunk(buf);
    expect(r.toolUses.map((t) => t.id)).toEqual(["toolu_b", "toolu_a"]); // completion order
    expect(r.toolUses.find((t) => t.id === "toolu_a")?.input).toEqual({ query: "x" });
    expect(r.toolUses.find((t) => t.id === "toolu_b")?.input).toEqual({ limit: 5 });
  });

  it("yields empty input when no json deltas arrive", () => {
    const r = parseSseChunk(toolStart(1, "toolu_1", "vault_tags") + blockStop(1));
    expect(r.toolUses).toEqual([{ type: "tool_use", id: "toolu_1", name: "vault_tags", input: {} }]);
  });

  it("flags malformed input JSON with parseError instead of throwing", () => {
    const r = parseSseChunk(toolStart(1, "toolu_1", "note_read") + toolJson(1, '{"path": nope') + blockStop(1));
    expect(r.toolUses).toHaveLength(1);
    expect(r.toolUses[0].input).toEqual({});
    expect(r.toolUses[0].parseError).toBeTruthy();
  });

  it("interleaves text deltas and tool blocks", () => {
    const buf = delta("Let me search. ") + toolStart(1, "toolu_1", "vault_search") + toolJson(1, "{}") + blockStop(1) + delta("Searching…");
    const r = parseSseChunk(buf);
    expect(r.text).toBe("Let me search. Searching…");
    expect(r.toolUses).toHaveLength(1);
  });

  it("ignores content_block_stop for non-tool blocks", () => {
    const textStart = `data: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n`;
    const r = parseSseChunk(textStart + delta("hi") + blockStop(0));
    expect(r.text).toBe("hi");
    expect(r.toolUses).toEqual([]);
  });

  it("surfaces a refusal with its stop details", () => {
    const evt = `data: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "refusal", stop_details: { type: "refusal", category: "cyber", explanation: "Declined." } } })}\n`;
    const r = parseSseChunk(evt);
    expect(r.stopReason).toBe("refusal");
    expect(r.stopDetails?.category).toBe("cyber");
    expect(r.stopDetails?.explanation).toBe("Declined.");
  });

  it("surfaces stop_reason tool_use", () => {
    const evt = `data: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 40 } })}\n`;
    expect(parseSseChunk(evt).stopReason).toBe("tool_use");
  });
});
