import { App } from "obsidian";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { vaultToolOptions, type VaultToolsHost } from "../../src/composition/vaultTools";
import { VaultTools } from "../../src/mcp/vaultTools";
import { AnthropicProvider } from "../../src/providers/anthropic";
import { DEFAULT_SETTINGS, type PluginSettings } from "../../src/types";
import { ChatSession } from "../../src/view/chat/chatSession";
import { TurnRunners, type TurnRunnersDeps, type TurnRunnersHost } from "../../src/view/chat/turnRunners";
import { apiModel, catalogOver } from "../fakes/modelsApi";

const MODEL = "claude-opus-5-6";

interface SentRequest {
  beta: string | undefined;
  body: { thinking?: unknown; output_config?: unknown; tools: Array<{ name: string; type?: string }>; messages: unknown[] };
}

const event = (value: unknown): string => `data: ${JSON.stringify(value)}\n\n`;
const end = (stop_reason: string): string => event({ type: "message_delta", delta: { stop_reason } });
const toolRound = [
  event({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t1", name: "note_read", input: {} } }),
  event({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"path":"A.md"}' } }),
  event({ type: "content_block_stop", index: 0 }),
  end("tool_use"),
].join("");
const pausedRound = [
  event({ type: "content_block_start", index: 0, content_block: { type: "server_tool_use", id: "s1", name: "web_search", input: {} } }),
  event({ type: "content_block_stop", index: 0 }),
  end("pause_turn"),
].join("");

/** One `GET /v1/models` response for the model; `full` reports every request field, otherwise none of them. */
const modelsResponse = (full: boolean) => {
  const model = apiModel(MODEL, "Claude Opus 5.6", full ? ["adaptive"] : [], full ? ["low", "medium", "high"] : []);
  return { data: [{ ...model, capabilities: { ...(model.capabilities as object), server_tools: { supported: full, web_search: { supported: full } } } }], has_more: false };
};

const realFetch = window.fetch;
beforeEach(() => { vi.stubGlobal("DOMParser", class {}); });
afterEach(() => { window.fetch = realFetch; vi.unstubAllGlobals(); vi.restoreAllMocks(); });

/** Runs one chat turn through the real runner, loop, provider, vault tools and catalog. */
async function turn(over: Partial<PluginSettings>, streams: string[] = [], afterRequest: () => Promise<unknown> = async () => undefined, reported: { full: boolean; cold?: boolean } = { full: true }) {
  const settings: PluginSettings = { ...DEFAULT_SETTINGS, ...over };
  const app = new App();
  app.vault.seed("A.md", "note text");
  const sent: SentRequest[] = [];
  const catalog = catalogOver(() => "https://api.example.com", async () => modelsResponse(reported.full));
  if (!reported.cold) await catalog.refresh(true);
  window.fetch = (async (_url: unknown, init?: RequestInit) => {
    sent.push({ beta: (init?.headers as Record<string, string>)["anthropic-beta"], body: JSON.parse(init?.body as string) as SentRequest["body"] });
    await afterRequest();
    return new Response(streams[sent.length - 1] ?? end("end_turn"), { status: 200 });
  }) as typeof window.fetch;
  const provider = new AnthropicProvider({ mode: "apiKey", apiKey: "sk-ant-api-test", oauthToken: "", baseUrl: "" }, {
    capabilities: (model) => catalog.capabilities(model),
    refreshModelCatalog: () => catalog.refresh(true),
  });
  const vaultTools = new VaultTools(app, vaultToolOptions({ app, settings, ontology: () => undefined, memoryNotePath: () => "Memory.md" } as unknown as VaultToolsHost, false));
  const chat = new ChatSession({ writes: () => false, setWrites: () => undefined, save: async () => undefined, notify: () => undefined });
  chat.controls = { model: MODEL, thinking: true, effort: "medium", showThinking: false, temperature: null, maxTokens: null };
  chat.mode.setCapable(true);
  const host = {
    settings,
    modelCatalogs: () => ({ claude: catalog }),
    router: () => ({ anthropic: provider, chatProvider: () => ({ provider, model: MODEL }), chatCapabilities: () => ({ cli: false }) }),
    composeSystemPrompt: () => "system",
    externalMcpTools: async () => [],
    agentTools: () => vaultTools,
  } as unknown as TurnRunnersHost;
  const runners = new TurnRunners(app, host, chat, { turnOverrides: () => ({ model: null, maxTokens: null }) } as unknown as TurnRunnersDeps);
  const result = await runners.agentTurn([{ role: "user", content: "Read A" }], { onText: () => undefined }, new AbortController().signal);
  return { sent, result, catalog };
}

describe("web tools of a chat request", () => {
  it("keeps client search on the first turn when discovery reports server search unsupported", async () => {
    const { sent, result } = await turn(
      { webSearchEnabled: true, webFetchEnabled: true, serverWebTools: true },
      [], undefined, { full: false, cold: true },
    );
    expect(result.error).toBeUndefined();
    const web = sent[0]!.body.tools.filter((tool) => tool.name.startsWith("web_"));
    expect(web.map((tool) => [tool.name, tool.type ? "server" : "client"])).toEqual([["web_fetch", "server"], ["web_search", "client"]]);
  });

  it.each([
    ["web_search", "webSearchEnabled", true, true, "server"],
    ["web_search", "webSearchEnabled", true, false, "client"],
    ["web_search", "webSearchEnabled", false, true, "none"],
    ["web_search", "webSearchEnabled", false, false, "none"],
    ["web_fetch", "webFetchEnabled", true, true, "server"],
    ["web_fetch", "webFetchEnabled", true, false, "client"],
    ["web_fetch", "webFetchEnabled", false, true, "none"],
    ["web_fetch", "webFetchEnabled", false, false, "none"],
  ] as const)("%s with %s %s and provider web tools %s: %s", async (name, gate, enabled, serverWebTools, expected) => {
    const { sent } = await turn({ [gate]: enabled, serverWebTools });
    const web = sent[0]!.body.tools.filter((tool) => tool.name.startsWith("web_"));
    expect(web.map((tool) => [tool.name, tool.type ? "server" : "client"])).toEqual(expected === "none" ? [] : [[name, expected]]);
  });
});

describe("the requests of one turn", () => {
  it("keep their thinking, effort, beta and tools when the model catalog changes between them", async () => {
    const reported = { full: true };
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const { sent, result, catalog } = await turn(
      { webSearchEnabled: true, webFetchEnabled: true, serverWebTools: true, agentProgressNotes: true },
      [toolRound, pausedRound],
      async () => { reported.full = false; now += 60 * 60_000; },
      reported,
    );
    expect(result.error).toBeUndefined();
    expect(sent).toHaveLength(3);
    expect(catalog.capabilities(MODEL)).toMatchObject({ thinking: "none", effortLevels: [], serverWebSearch: false });
    const shape = ({ beta, body }: SentRequest) => ({ beta, thinking: body.thinking, effort: body.output_config, tools: body.tools });
    expect(shape(sent[0]!)).toMatchObject({ beta: "thinking-display-updates-2026-08-18", thinking: { type: "adaptive", display: "updates" }, effort: { effort: "medium" } });
    expect(shape(sent[1]!)).toEqual(shape(sent[0]!));
    expect(shape(sent[2]!)).toEqual(shape(sent[0]!));
  });
});
