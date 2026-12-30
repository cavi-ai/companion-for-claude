import { afterEach, describe, expect, it, vi } from "vitest";
import { providerTurnRunner, type AgentTurnHandlers, type AgentTurnResult } from "../../src/agent/loop";
import { toAnthropicTools, withServerWebTools } from "../../src/agent/tools";
import { parseModelList } from "../../src/claude/modelList";
import type { McpToolDef } from "../../src/mcp/protocol";
import { ModelCatalog, UNREPORTED, type ModelCapabilities } from "../../src/models/catalog";
import { AnthropicProvider } from "../../src/providers/anthropic";
import type { CompletionRequest } from "../../src/providers/types";
import { apiModel } from "../fakes/modelsApi";

const def = (name: string): McpToolDef => ({ name, description: name, inputSchema: { type: "object" }, annotations: { readOnlyHint: true } });
const clientTools = toAnthropicTools([def("note_read"), def("web_search"), def("web_fetch")]);

/** A recorded `GET /v1/models` response for one model; `webSearch` is what it reports for the server tool. */
const recorded = (webSearch?: boolean) => {
  const model = apiModel("claude-opus-5-6", "Claude Opus 5.6", ["adaptive"], ["low", "medium", "high", "xhigh", "max"]);
  const capabilities = { ...(model.capabilities as object), ...(webSearch === undefined ? {} : { server_tools: { supported: true, web_search: { supported: webSearch }, code_execution: { supported: true } } }) };
  return { data: [{ ...model, capabilities }], has_more: false };
};
const capsFor = (webSearch?: boolean): ModelCapabilities => parseModelList(recorded(webSearch))[0]!.capabilities!;

const event = (value: unknown): string => `data: ${JSON.stringify(value)}\n\n`;
const block = (index: number, content_block: unknown, ...deltas: unknown[]): string[] => [
  event({ type: "content_block_start", index, content_block }),
  ...deltas.map((delta) => event({ type: "content_block_delta", index, delta })),
  event({ type: "content_block_stop", index }),
];
const text = (index: number, value: string, ...citations: unknown[]): string[] =>
  block(index, { type: "text", text: "" }, ...citations.map((citation) => ({ type: "citations_delta", citation })), { type: "text_delta", text: value });
const end = (stop_reason: string): string => event({ type: "message_delta", delta: { stop_reason } });

const searchCall = (index: number): string[] => block(index, { type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: {} }, { type: "input_json_delta", partial_json: '{"query":"Claude Shannon"}' });
const searchResult = {
  type: "web_search_tool_result", tool_use_id: "srvtoolu_1",
  content: [{ type: "web_search_result", url: "https://example.com/shannon", title: "Claude Shannon", encrypted_content: "opaque", page_age: "April 30, 2025" }],
};
const searchCitation = { type: "web_search_result_location", url: "https://example.com/shannon", title: "Claude Shannon", encrypted_index: "index", cited_text: 'An American "mathematician"' };

interface Body { tools: Array<Record<string, unknown>>; messages: Array<{ role: string; content: Array<Record<string, unknown>> }> }

const realFetch = window.fetch;
afterEach(() => { window.fetch = realFetch; });

async function turn(streams: string[][], opts: { caps?: ModelCapabilities; handlers?: Partial<AgentTurnHandlers>; oneChunk?: boolean } = {}): Promise<{ bodies: Body[]; result: AgentTurnResult; executed: string[] }> {
  const caps = opts.caps ?? capsFor(true);
  const bodies: Body[] = [];
  const executed: string[] = [];
  window.fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(init?.body as string) as Body);
    return new Response((streams[bodies.length - 1] ?? [end("end_turn")]).join(""), { status: 200 });
  }) as typeof window.fetch;
  const provider = new AnthropicProvider({ mode: "apiKey", apiKey: "sk-ant-api-test", oauthToken: "", baseUrl: "" }, { capabilities: () => caps });
  const request: CompletionRequest = { system: "sys", messages: [{ role: "user", content: "Who was Shannon?" }], model: "claude-opus-5-6", maxTokens: 1000, ...withServerWebTools(clientTools, caps) };
  const runner = providerTurnRunner({
    stream: (req, handlers) => provider.stream(req, handlers),
    execute: async (call) => { executed.push(call.name); return { type: "tool_result", tool_use_id: call.id, content: "note text" }; },
    maxIterations: 3,
  });
  return { bodies, executed, result: await runner.run(request, { onText: () => undefined, ...opts.handlers }) };
}

describe("server web tools in a request", () => {
  it("replace the client web tools", async () => {
    const { bodies } = await turn([]);
    const tools = bodies[0]!.tools;
    expect(tools.map((tool) => tool.type ?? tool.name)).toEqual(expect.arrayContaining(["web_search_20260318", "web_fetch_20260318", "note_read"]));
    expect(tools.filter((tool) => tool.input_schema).map((tool) => tool.name)).toEqual(["note_read"]);
    expect(tools.find((tool) => tool.name === "web_fetch")).toMatchObject({ citations: { enabled: true } });
  });

  it("leave client search in place for a model that reports no server search", async () => {
    const { bodies } = await turn([], { caps: capsFor(false) });
    expect(bodies[0]!.tools.filter((tool) => tool.input_schema).map((tool) => tool.name)).toEqual(["note_read", "web_search"]);
    expect(bodies[0]!.tools.map((tool) => tool.type)).not.toContain("web_search_20260318");
  });

  it("follow the setting alone when the model reports nothing", () => {
    expect(withServerWebTools(clientTools, capsFor()).serverTools).toEqual(["web_search", "web_fetch"]);
    expect(withServerWebTools(clientTools, UNREPORTED).serverTools).toEqual(["web_search", "web_fetch"]);
  });

  it("keep what the model reported after a restart", () => {
    let stored: unknown;
    const catalog = (load: () => unknown) => new ModelCatalog({
      source: { identity: () => "key", scope: () => "https://api.example.com", list: async () => parseModelList(recorded(false)) },
      store: { load, save: (snapshot) => { stored = JSON.parse(JSON.stringify(snapshot)); } },
    });
    return catalog(() => null).refresh().then(() => {
      expect(catalog(() => stored).capabilities("claude-opus-5-6").serverWebSearch).toBe(false);
    });
  });
});

describe("a turn that used server web tools", () => {
  it("shows the search, breaks the paragraph after it, and links the cited page with its passage", async () => {
    const seen: string[] = [];
    const { result, executed } = await turn([[...text(0, "Searching."), ...searchCall(1), ...block(2, searchResult), ...text(3, "Shannon was born in 1916", searchCitation), ...text(4, "."), end("end_turn")]], {
      handlers: { onToolStart: (call) => seen.push(`start ${call.name}`), onToolResult: (call, outcome) => seen.push(`result ${call.name}: ${outcome.content}`), onText: (delta) => seen.push(delta) },
    });
    expect(result.text).toBe('Searching.\n\nShannon was born in 1916 ([Claude Shannon](<https://example.com/shannon> "An American \\"mathematician\\"")).');
    expect(seen.slice(0, 3)).toEqual(["Searching.", "start web_search", "result web_search: Claude Shannon\nhttps://example.com/shannon"]);
    expect(result.trace).toMatchObject([{ name: "web_search", ok: true }]);
    expect(executed).toEqual([]);
  });

  it.each(["same response", "continuation"])("links a passage to the fetched page in the %s", async (round) => {
    const fetched = { type: "web_fetch_tool_result", tool_use_id: "srvtoolu_1", content: { type: "web_fetch_result", url: "https://example.com/article", content: { type: "document", source: { type: "text", media_type: "text/plain", data: "Body" }, title: "An [odd] title", citations: { enabled: true } } } };
    const citation = { type: "char_location", document_index: 0, document_title: "An [odd] title", start_char_index: 0, end_char_index: 4, cited_text: "Body" };
    const call = block(0, { type: "server_tool_use", id: "srvtoolu_1", name: "web_fetch", input: { url: "https://example.com/article" } });
    const reply = [...block(1, fetched), ...text(2, "It says so", citation), end("end_turn")];
    const { result } = await turn(round === "continuation" ? [[...call, end("pause_turn")], reply] : [[...call, ...reply]]);
    expect(result.trace).toMatchObject([{ name: "web_fetch", ok: true, resultPreview: "An [odd] title\nhttps://example.com/article" }]);
    expect(result.text.trim()).toBe('It says so ([An \\[odd\\] title](<https://example.com/article> "Body"))');
  });

  it("reports a failed search as a failed tool call", async () => {
    const failed = { type: "web_search_tool_result", tool_use_id: "srvtoolu_1", content: { type: "web_search_tool_result_error", error_code: "max_uses_exceeded" } };
    const { result } = await turn([[...searchCall(0), ...block(1, failed), ...text(2, "No results."), end("end_turn")]]);
    expect(result.trace).toMatchObject([{ name: "web_search", ok: false, resultPreview: "max_uses_exceeded" }]);
  });

  it("continues a paused turn with the reply unchanged, the same tools and no user message", async () => {
    const { bodies, result } = await turn([
      [...searchCall(0), ...block(1, searchResult), ...text(2, "First part", searchCitation), end("pause_turn")],
      [...text(0, "Second part."), end("end_turn")],
    ]);
    expect(bodies).toHaveLength(2);
    expect(bodies[1]!.tools).toEqual(bodies[0]!.tools);
    expect(bodies[1]!.messages.map((message) => message.role)).toEqual(["user", "assistant"]);
    expect(bodies[1]!.messages[1]!.content).toEqual([
      { type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: { query: "Claude Shannon" } },
      searchResult,
      { type: "text", text: "First part", citations: [searchCitation] },
    ]);
    expect(result.text).toMatch(/First part .*\n\nSecond part\.$/s);
  });

  it("stops continuing at the iteration cap", async () => {
    const paused = [...searchCall(0), end("pause_turn")];
    const { bodies, result } = await turn([paused, paused, paused, paused]);
    expect(bodies).toHaveLength(3);
    expect(result.capped).toBe(true);
  });

  it("answers only the client call when a server call waits beside it", async () => {
    const onToolStart = vi.fn();
    const onToolResult = vi.fn();
    const { bodies, executed, result } = await turn([
      [...searchCall(0), ...block(1, { type: "tool_use", id: "t1", name: "note_read", input: {} }, { type: "input_json_delta", partial_json: '{"path":"A.md"}' }), end("tool_use")],
      [...block(0, searchResult), end("end_turn")],
    ], { handlers: { onToolStart, onToolResult } });
    expect(executed).toEqual(["note_read"]);
    expect(bodies[1]!.messages[1]!.content.map((item) => item.type)).toEqual(["server_tool_use", "tool_use"]);
    expect(bodies[1]!.messages[2]!.content).toMatchObject([{ type: "tool_result", tool_use_id: "t1" }]);
    expect(onToolStart.mock.calls.map(([call]) => call.id)).toEqual(["srvtoolu_1", "t1"]);
    expect(onToolResult.mock.calls.map(([call]) => call.id)).toEqual(["t1", "srvtoolu_1"]);
    expect(result.trace).toMatchObject([{ name: "note_read" }, { name: "web_search", ok: true, resultPreview: "Claude Shannon\nhttps://example.com/shannon" }]);
  });
});
