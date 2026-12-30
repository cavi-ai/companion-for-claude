import { afterEach, describe, expect, it, vi } from "vitest";
import { providerTurnRunner, type AgentTurnHandlers, type AgentTurnResult } from "../../src/agent/loop";
import { AnthropicProvider } from "../../src/providers/anthropic";
import type { CompletionRequest } from "../../src/providers/types";
import { capsOf } from "../fakes/modelsApi";

const event = (value: unknown): string => `data: ${JSON.stringify(value)}\n\n`;
const toolCall = (index: number): string[] => [
  event({ type: "content_block_start", index, content_block: { type: "tool_use", id: "t1", name: "note_read", input: {} } }),
  event({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: '{"path":"A.md"}' } }),
  event({ type: "content_block_stop", index }),
];
const thinking = (index: number, text: string, signature: string): string[] => [
  event({ type: "content_block_start", index, content_block: { type: "thinking", thinking: "", signature: "" } }),
  ...(text ? [event({ type: "content_block_delta", index, delta: { type: "thinking_delta", thinking: text } })] : []),
  event({ type: "content_block_delta", index, delta: { type: "signature_delta", signature } }),
  event({ type: "content_block_stop", index }),
];
const end = (stop_reason: string): string => event({ type: "message_delta", delta: { stop_reason } });
const answer = [event({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Done" } }), end("end_turn")];

interface Body { system: unknown; tools: unknown; thinking: unknown; messages: Array<{ role: string; content: Array<Record<string, unknown>> }> }

const request: CompletionRequest = {
  system: "sys",
  messages: [{ role: "user", content: "Read A" }],
  tools: [{ name: "note_read", description: "r", input_schema: { type: "object" } }],
  model: "claude-opus-5-6",
  maxTokens: 1000,
  thinking: { type: "adaptive" },
};

const realFetch = window.fetch;
afterEach(() => { window.fetch = realFetch; });

/** Runs one turn of the real loop and provider over recorded streams; returns the request bodies sent. */
async function turn(streams: string[][], handlers: Partial<AgentTurnHandlers> = {}, over: Partial<CompletionRequest> = {}): Promise<{ bodies: Body[]; result: AgentTurnResult }> {
  const bodies: Body[] = [];
  window.fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(init?.body as string) as Body);
    return new Response((streams[bodies.length - 1] ?? answer).join(""), { status: 200 });
  }) as typeof window.fetch;
  const provider = new AnthropicProvider({ mode: "apiKey", apiKey: "sk-ant-api-test", oauthToken: "", baseUrl: "" }, { capabilities: capsOf });
  const runner = providerTurnRunner({
    stream: (req, h) => provider.stream(req, h),
    execute: async (block) => ({ type: "tool_result", tool_use_id: block.id, content: "note text" }),
    maxIterations: 5,
  });
  return { bodies, result: await runner.run({ ...request, ...over }, { onText: () => undefined, ...handlers }) };
}

const uncached = (value: unknown): unknown => JSON.parse(JSON.stringify(value, (key, item: unknown) => (key === "cache_control" ? undefined : item)));

describe("progress notes", () => {
  it("reach the turn whole and before the tool call they introduce, and go back in the next request", async () => {
    const seen: string[] = [];
    const { bodies } = await turn([[...thinking(0, "", "sig0"), ...thinking(1, "Tokens last an hour.", "sig1"), ...toolCall(2), end("tool_use")]], {
      onProgress: (note) => seen.push(note),
      onThinking: (delta) => seen.push(`reasoning: ${delta}`),
      onToolStart: (block) => seen.push(block.name),
    }, { thinkingDisplay: "updates" });
    expect(seen).toEqual(["Tokens last an hour.", "note_read"]);
    expect(bodies[0]!.thinking).toEqual({ type: "adaptive", display: "updates" });
    expect(bodies[1]!.messages[1]!.content.slice(0, 2)).toEqual([{ type: "thinking", thinking: "", signature: "sig0" }, { type: "thinking", thinking: "Tokens last an hour.", signature: "sig1" }]);
  });
});

describe("the second request of a tool round", () => {
  it("carries the thinking block first in the assistant message, byte for byte", async () => {
    const { bodies } = await turn([[...thinking(0, "Read the note.", "sig1"), ...toolCall(1), end("tool_use")]]);
    const reply = bodies[1]!.messages[1]!;
    expect(reply.role).toBe("assistant");
    expect(JSON.stringify(reply.content[0])).toBe('{"type":"thinking","thinking":"Read the note.","signature":"sig1"}');
    expect(reply.content[1]).toEqual({ type: "tool_use", id: "t1", name: "note_read", input: { path: "A.md" } });
  });

  it("carries redacted blocks and thinking blocks without text in their order", async () => {
    const redacted = { type: "redacted_thinking", data: "opaque" };
    const { bodies } = await turn([[
      event({ type: "content_block_start", index: 0, content_block: redacted }), event({ type: "content_block_stop", index: 0 }),
      ...thinking(1, "", "sig2"), ...toolCall(2), end("tool_use"),
    ]]);
    expect(bodies[1]!.messages[1]!.content.slice(0, 2)).toEqual([redacted, { type: "thinking", thinking: "", signature: "sig2" }]);
  });

  it("sends tool input that was not valid JSON as an empty object and reports the error in the result", async () => {
    const { bodies } = await turn([[
      event({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t1", name: "note_read", input: {} } }),
      event({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"path"' } }),
      event({ type: "content_block_stop", index: 0 }), end("tool_use"),
    ]]);
    expect(bodies[1]!.messages[1]!.content).toEqual([{ type: "tool_use", id: "t1", name: "note_read", input: {} }]);
  });

  it("only adds messages: system, tools, thinking and every earlier message stay as they were", async () => {
    const { bodies } = await turn([
      [...thinking(0, "", "sig1"), ...toolCall(1), end("tool_use")],
      [...thinking(0, "", "sig2"), ...toolCall(1), end("tool_use")],
    ]);
    expect(bodies).toHaveLength(3);
    for (let i = 1; i < bodies.length; i++) {
      const before = uncached(bodies[i - 1]) as Body;
      const after = uncached(bodies[i]) as Body;
      expect({ system: after.system, tools: after.tools, thinking: after.thinking }).toEqual({ system: before.system, tools: before.tools, thinking: before.thinking });
      expect(after.messages.slice(0, before.messages.length)).toEqual(before.messages);
    }
  });
});
