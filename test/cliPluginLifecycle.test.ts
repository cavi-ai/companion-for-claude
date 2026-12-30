import { App, Modal, FileSystemAdapter } from "obsidian";
import { afterEach, describe, expect, it, vi } from "vitest";
import ClaudeCompanionPlugin from "../src/main";
import { McpHttpServer } from "../src/mcp/server";
import { claudeBackend } from "../src/cli/backends/claude";
import { CliSession } from "../src/cli/session";
import { DEFAULT_SETTINGS } from "../src/types";
import { answering, initialized, messageChunk, ScriptedAcpAgent } from "./fakes/acpAgent";
import { buildPlugin } from "./fakes/plugin";

afterEach(() => vi.restoreAllMocks());

const runtime = () => ({
  find: async () => ({ executable: "claude", version: "2.1.257" }),
  probe: async () => ({ loggedIn: true, method: "claude.ai" }),
  writeSystemPromptFile: async () => "/tmp/p.md",
  writeMcpConfigFile: vi.fn(async () => "/tmp/mcp.json"),
  removeFile: vi.fn(async () => undefined),
  spawn: vi.fn(() => { throw new Error("spawn is stubbed at the session level"); }),
});

function plugin(rt: ReturnType<typeof runtime>, app = new App()): ClaudeCompanionPlugin {
  (app.vault as unknown as { adapter: unknown }).adapter = new FileSystemAdapter("/vault");
  return buildPlugin({
    settings: { ...structuredClone(DEFAULT_SETTINGS), chatBackend: "claude-cli", apiKey: "" },
    convState: { conversations: [{ id: "c1", title: "t", createdAt: 1, updatedAt: 1, messages: [] }, { id: "c2", title: "t", createdAt: 1, updatedAt: 1, messages: [] }], activeId: "c1" },
    mcpLifecycleEnded: false,
    _router: null,
    persist: async () => undefined,
    mcpSyncChain: Promise.resolve(),
    _cliRuntime: rt,
    composeSystemPrompt: () => "sys",
    agentTools: () => ({ definitions: () => [], call: async () => "" }),
  }, app);
}

describe("plugin Claude CLI lifecycle", () => {
  it("starts a scoped chat bridge per session, reuses a session per conversation, and tears everything down on unload", async () => {
    const start = vi.spyOn(McpHttpServer.prototype, "start").mockResolvedValue(undefined);
    vi.spyOn(McpHttpServer.prototype, "isRunning").mockReturnValue(true);
    vi.spyOn(McpHttpServer.prototype, "address").mockReturnValue({ port: 4321 });
    const stop = vi.spyOn(McpHttpServer.prototype, "stop").mockResolvedValue(undefined);
    const run = vi.spyOn(CliSession.prototype, "run").mockResolvedValue({ text: "", trace: [] });
    const close = vi.spyOn(CliSession.prototype, "close").mockResolvedValue(undefined);
    const rt = runtime();
    const p = plugin(rt);
    await p.router().claudeCli.refresh();
    const deps = { confirmWrite: async () => true, proposeEdit: async () => "" };
    const a = await p.cliTurnRunner({ conversationId: "c1", run: "chat" as const, model: "claude-sonnet-5", deps, transcript: "" });
    const b = await p.cliTurnRunner({ conversationId: "c1", run: "chat" as const, model: "claude-sonnet-5", deps, transcript: "" });
    expect(a).toBe(b);
    expect(start).toHaveBeenCalledOnce();
    const c = await p.cliTurnRunner({ conversationId: "c2", run: "chat" as const, model: "claude-sonnet-5", deps, transcript: "" });
    expect(c).not.toBe(a);
    const off = await p.cliTurnRunner({ conversationId: "c1", run: "off" as const, model: "claude-sonnet-5", deps, transcript: "" });
    expect(off).not.toBe(a);
    expect(start).toHaveBeenCalledTimes(3);
    expect(run).not.toHaveBeenCalled();
    expect((p as unknown as { convState: { conversations: { id: string; cliSessionId?: string }[] } }).convState.conversations.every((x) => typeof x.cliSessionId === "string")).toBe(true);
    p.onunload();
    await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(3));
    await vi.waitFor(() => expect(stop).toHaveBeenCalledTimes(3));
    expect(rt.removeFile).toHaveBeenCalledTimes(6);
    expect(rt.removeFile).toHaveBeenCalledWith("/tmp/p.md");
    expect(rt.removeFile).toHaveBeenCalledWith("/tmp/mcp.json");
  });

  it("passes the conversation's chat project into the CLI system prompt", async () => {
    vi.spyOn(McpHttpServer.prototype, "start").mockResolvedValue(undefined);
    vi.spyOn(McpHttpServer.prototype, "address").mockReturnValue({ port: 4321 });
    vi.spyOn(McpHttpServer.prototype, "stop").mockResolvedValue(undefined);
    const rt = runtime();
    const seenPrompts: string[] = [];
    rt.writeSystemPromptFile = async (text: string) => { seenPrompts.push(text); return "/tmp/p.md"; };
    const p = plugin(rt);
    (p as unknown as { convState: { conversations: { id: string; projectId?: string }[] } }).convState.conversations[0]!.projectId = "Claude/Projects/Widgets.md";
    Object.assign(p as unknown as Record<string, unknown>, {
      composeSystemPrompt: ClaudeCompanionPlugin.prototype.composeSystemPrompt,
      listChatProjects: async () => [{ id: "Claude/Projects/Widgets.md", name: "Widgets", folder: null, pinned: [], instructions: "Ship widgets on time.", source: "note" as const }],
    });
    await p.router().claudeCli.refresh();
    const deps = { confirmWrite: async () => true, proposeEdit: async () => "" };
    await p.cliTurnRunner({ conversationId: "c1", run: "chat" as const, model: "claude-sonnet-5", deps, transcript: "" });
    expect(seenPrompts[0]).toContain("Chat project: Widgets");
    expect(seenPrompts[0]).toContain("Ship widgets on time.");
  });

  it("keeps write confirmation bound to the conversation whose CLI called it", async () => {
    const bridges: McpHttpServer[] = [];
    vi.spyOn(McpHttpServer.prototype, "start").mockImplementation(async function (this: McpHttpServer) { bridges.push(this); });
    vi.spyOn(McpHttpServer.prototype, "address").mockReturnValue({ port: 4321 });
    vi.spyOn(McpHttpServer.prototype, "stop").mockResolvedValue(undefined);
    const p = plugin(runtime());
    await p.router().claudeCli.refresh();
    const seen: string[] = [];
    const deps = (id: string, allowed: boolean) => ({
      confirmWrite: async () => { seen.push(id); return allowed; },
      proposeEdit: async () => id,
    });

    await p.cliTurnRunner({ conversationId: "c1", run: "chat" as const, model: "claude-sonnet-5", deps: deps("c1", false), transcript: "" });
    await p.cliTurnRunner({ conversationId: "c2", run: "chat" as const, model: "claude-sonnet-5", deps: deps("c2", true), transcript: "" });

    type Registry = { call(name: string, args: Record<string, unknown>): Promise<string> };
    expect(bridges).toHaveLength(2);
    const [c1, c2] = bridges;
    expect(c1).not.toBe(c2);
    const registry = (c1 as unknown as { tools: Registry }).tools;
    const result = JSON.parse(await registry.call("permission_prompt", {
      tool_name: "mcp__obsidian-vault__note_create",
      input: { title: "Scoped" },
      tool_use_id: "toolu_1",
    })) as { behavior: string };
    expect(result.behavior).toBe("deny");
    expect(seen).toEqual(["c1"]);
  });

  it("spawns a fresh session and keeps history when the previous one is spent", async () => {
    vi.spyOn(McpHttpServer.prototype, "start").mockResolvedValue(undefined);
    vi.spyOn(McpHttpServer.prototype, "isRunning").mockReturnValue(true);
    vi.spyOn(McpHttpServer.prototype, "address").mockReturnValue({ port: 4321 });
    vi.spyOn(McpHttpServer.prototype, "stop").mockResolvedValue(undefined);
    vi.spyOn(CliSession.prototype, "run").mockResolvedValue({ text: "", trace: [] });
    vi.spyOn(CliSession.prototype, "close").mockResolvedValue(undefined);
    const rt = runtime();
    const p = plugin(rt);
    await p.router().claudeCli.refresh();
    const deps = { confirmWrite: async () => true, proposeEdit: async () => "" };
    const opts = { conversationId: "c1", run: "chat" as const, model: "claude-sonnet-5", deps, transcript: "" };
    const a = await p.cliTurnRunner(opts);
    type ConvOut = { convState: { conversations: { id: string; cliSessionId?: string; cliSessionHistory?: string[] }[] } };
    const firstConvo = () => (p as unknown as ConvOut).convState.conversations.find((c) => c.id === "c1")!;
    const firstId = firstConvo().cliSessionId;
    expect(typeof firstId).toBe("string");
    // The process is spent (interrupted or exited); run() is mocked so `child` stays null and interrupt() would no-op — spy isClosed directly instead.
    vi.spyOn(CliSession.prototype, "isClosed").mockReturnValue(true);
    const b = await p.cliTurnRunner(opts);
    expect(b).not.toBe(a);
    expect(firstConvo().cliSessionId).not.toBe(firstId);
    expect(firstConvo().cliSessionHistory).toEqual([firstId]);
  });

  it("refuses to build a runner when the CLI is not signed in", async () => {
    const rt = runtime();
    rt.probe = async () => ({ loggedIn: false, method: "" });
    const p = plugin(rt);
    await p.router().claudeCli.refresh();
    await expect(p.cliTurnRunner({ conversationId: "c1", run: "chat" as const, model: "m", deps: { confirmWrite: async () => true, proposeEdit: async () => "" }, transcript: "" })).rejects.toThrow(/not signed in/);
  });

  it("says what keeps the installed CLI from running instead of asking for a sign-in", async () => {
    const problem = "Claude Code 2.1.257 does not support --print, which Companion needs to run it. Install a version that does.";
    const rt = runtime();
    const p = plugin({ ...rt, probe: async () => ({ loggedIn: false, method: "", problem }) });
    await p.router().claudeCli.refresh();
    const turn = p.cliTurnRunner({ conversationId: "c1", run: "chat" as const, model: "m", deps: { confirmWrite: async () => true, proposeEdit: async () => "" }, transcript: "" });
    await expect(turn).rejects.toThrow(new Error(problem));
  });

  it("keeps the sign-in probe across a settings save (router rebuild reuses the same ClaudeCliProvider)", async () => {
    const rt = runtime();
    const p = plugin(rt);
    const before = p.router().claudeCli;
    await before.refresh();
    expect(before.hasCredentials()).toBe(true);
    await p.saveSettings();
    const after = p.router().claudeCli;
    expect(after).toBe(before);
    expect(after.hasCredentials()).toBe(true);
  });

  it("writes MCP config to a temp file, keeps bearer tokens off argv, and cleans it up on close", async () => {
    vi.spyOn(McpHttpServer.prototype, "start").mockResolvedValue(undefined);
    vi.spyOn(McpHttpServer.prototype, "isRunning").mockReturnValue(true);
    vi.spyOn(McpHttpServer.prototype, "address").mockReturnValue({ port: 4321 });
    vi.spyOn(McpHttpServer.prototype, "stop").mockResolvedValue(undefined);
    vi.spyOn(CliSession.prototype, "run").mockResolvedValue({ text: "", trace: [] });
    vi.spyOn(CliSession.prototype, "close").mockResolvedValue(undefined);
    const rt = runtime();
    const writtenConfigs: string[] = [];
    rt.writeMcpConfigFile = vi.fn(async (json: string) => {
      writtenConfigs.push(json);
      return `/tmp/mcp-${writtenConfigs.length}.json`;
    });
    const spawnedArgvs: string[][] = [];
    rt.spawn = vi.fn((_exec: string, argv: string[]) => {
      spawnedArgvs.push(argv);
      throw new Error("spawn is stubbed");
    });
    const buildArgv = vi.spyOn(claudeBackend, "buildArgv");
    const p = plugin(rt);
    await p.router().claudeCli.refresh();
    const deps = { confirmWrite: async () => true, proposeEdit: async () => "" };
    const runner = await p.cliTurnRunner({ conversationId: "c1", run: "chat" as const, model: "claude-sonnet-5", deps, transcript: "" });
    expect(writtenConfigs).toHaveLength(1);
    expect(writtenConfigs[0]).toContain("Bearer ");
    expect(buildArgv).toHaveBeenCalledOnce();
    const argv = buildArgv.mock.results[0]?.value as string[];
    expect(argv[argv.indexOf("--mcp-config") + 1]).toBe("/tmp/mcp-1.json");
    expect(argv.join(" ")).not.toContain("Bearer ");
    expect(runner).toBeDefined();
    p.onunload();
    await vi.waitFor(() => expect(rt.removeFile).toHaveBeenCalledWith("/tmp/mcp-1.json"));
    expect(rt.removeFile).toHaveBeenCalledWith("/tmp/p.md");
    expect(spawnedArgvs).toEqual([]);
  });

  it("removes both prompt and MCP config temp files on startup failure", async () => {
    vi.spyOn(McpHttpServer.prototype, "start").mockResolvedValue(undefined);
    vi.spyOn(McpHttpServer.prototype, "address").mockReturnValue({ port: 4321 });
    const stop = vi.spyOn(McpHttpServer.prototype, "stop").mockResolvedValue(undefined);
    const rt = runtime();
    rt.writeMcpConfigFile = vi.fn(async () => "/tmp/mcp-fail.json");
    const p = plugin(rt);
    Object.assign(p as unknown as Record<string, unknown>, {
      setConversationCliSession: async () => { throw new Error("persist failed"); },
    });
    await p.router().claudeCli.refresh();
    const deps = { confirmWrite: async () => true, proposeEdit: async () => "" };
    await expect(
      p.cliTurnRunner({ conversationId: "c1", run: "chat" as const, model: "claude-sonnet-5", deps, transcript: "" }),
    ).rejects.toThrow("persist failed");
    expect(stop).toHaveBeenCalledOnce();
    expect(rt.removeFile).toHaveBeenCalledWith("/tmp/p.md");
    expect(rt.removeFile).toHaveBeenCalledWith("/tmp/mcp-fail.json");
  });

  it("waits for the CLI probe without interrupting startup with optional setup", async () => {
    const rt = runtime();
    rt.probe = async () => { await new Promise((resolve) => setTimeout(resolve, 0)); return { loggedIn: true, method: "claude.ai" }; };
    const p = plugin(rt);
    p.settings.ontologyEnabled = false;
    const opened = vi.spyOn(Modal.prototype, "open");
    await p.onboarding().runFirstRun(p.router().claudeCli.refresh());
    expect(p.router().claudeCli.hasCredentials()).toBe(true);
    expect(opened).not.toHaveBeenCalled();
  });

  it("invalidates a conversation's pooled session and forwards interrupts without affecting others", async () => {
    vi.spyOn(McpHttpServer.prototype, "start").mockResolvedValue(undefined);
    vi.spyOn(McpHttpServer.prototype, "address").mockReturnValue({ port: 4321 });
    const stop = vi.spyOn(McpHttpServer.prototype, "stop").mockResolvedValue(undefined);
    const close = vi.spyOn(CliSession.prototype, "close").mockResolvedValue(undefined);
    const interrupt = vi.spyOn(CliSession.prototype, "interrupt").mockImplementation(() => undefined);
    const rt = runtime();
    const p = plugin(rt);
    await p.router().claudeCli.refresh();
    const deps = { confirmWrite: async () => true, proposeEdit: async () => "" };

    const a1 = await p.cliTurnRunner({ conversationId: "c1", run: "chat" as const, model: "claude-sonnet-5", deps, transcript: "" });
    const c2 = await p.cliTurnRunner({ conversationId: "c2", run: "chat" as const, model: "claude-sonnet-5", deps, transcript: "" });

    p.interruptCliTurn("c1");
    expect(interrupt).toHaveBeenCalledOnce();

    p.invalidateCliSession("c1");
    const a2 = await p.cliTurnRunner({ conversationId: "c1", run: "chat" as const, model: "claude-sonnet-5", deps, transcript: "" });
    const c2Again = await p.cliTurnRunner({ conversationId: "c2", run: "chat" as const, model: "claude-sonnet-5", deps, transcript: "" });

    expect(a2).not.toBe(a1);
    expect(c2Again).toBe(c2);
    expect(close).toHaveBeenCalledOnce();
    expect(stop).toHaveBeenCalledOnce();
  });

  it("routes agy-cli as a per-turn backend without starting a bridge or writing temp files", async () => {
    const start = vi.spyOn(McpHttpServer.prototype, "start").mockResolvedValue(undefined);
    const rt = runtime();
    const writePrompt = vi.spyOn(rt, "writeSystemPromptFile");
    const p = plugin(rt);
    p.settings.chatBackend = "agy-cli";
    await p.router().agyCli.refresh();
    const deps = { confirmWrite: async () => true, proposeEdit: async () => "" };

    const runner = await p.cliTurnRunner({ conversationId: "c1", run: "chat" as const, model: "gemini-2.5-pro", deps, transcript: "" });
    expect(runner).toBeInstanceOf(CliSession);
    expect(start).not.toHaveBeenCalled();
    expect(writePrompt).not.toHaveBeenCalled();
    expect(rt.writeMcpConfigFile).not.toHaveBeenCalled();
  });

  it("uses runtimeOverride set directly via plugin._cliRuntime", () => {
    const rt = runtime();
    const p = plugin(rt);
    expect(p.cliRuntime()).toBe(rt);
    const replacement = runtime();
    (p as unknown as { _cliRuntime: typeof rt | null })._cliRuntime = replacement;
    expect(p.cliRuntime()).toBe(replacement);
  });
});

describe("plugin ACP agent lifecycle", () => {
  function appWithLocalStorage() {
    const stored = new Map<string, unknown>();
    return Object.assign(new App(), {
      loadLocalStorage: (key: string) => stored.get(key) ?? null,
      saveLocalStorage: (key: string, value: unknown) => { stored.set(key, value); },
    });
  }

  it("only probes a locally configured command and keeps it out of vault settings", async () => {
    const app = appWithLocalStorage();
    const rt = { ...runtime(), find: vi.fn(runtime().find), listModels: vi.fn(async () => []) };
    let vaultData: unknown = { settings: { chatBackend: "acp-cli", acpCommand: "synced-agent --acp" } };
    const loadData = async () => vaultData;
    const p = plugin(rt, app);
    Object.assign(p, { loadData, saveData: async (data: unknown) => { vaultData = data; }, persist: ClaudeCompanionPlugin.prototype.persist });
    await p.loadSettings();
    expect((await p.router().acpCli.refresh()).ok).toBe(false);
    expect(await p.router().acpCli.listModels()).toEqual([]);
    expect(rt.find).not.toHaveBeenCalled();

    p.settings.acpCommand = "local-agent --acp";
    await p.saveSettings();
    expect(vaultData).not.toHaveProperty("settings.acpCommand");
    const originalScope = p.router().acpCli.backend.protocol?.sessionScope;
    expect(originalScope).toBeTruthy();

    const reloaded = plugin(rt, app);
    Object.assign(reloaded, { loadData });
    await reloaded.loadSettings();
    expect(reloaded.settings.acpCommand).toBe("local-agent --acp");
    expect(reloaded.router().acpCli.backend.protocol?.sessionScope).toBe(originalScope);
    expect((await reloaded.router().acpCli.refresh()).ok).toBe(true);
    expect(rt.find.mock.calls).toHaveLength(1);

    reloaded.settings.acpCommand = "another-agent --acp";
    await reloaded.saveSettings();
    expect(reloaded.router().acpCli.backend.protocol?.sessionScope).not.toBe(originalScope);
  });

  function acpPlugin(kind: string) {
    vi.spyOn(McpHttpServer.prototype, "start").mockResolvedValue(undefined);
    vi.spyOn(McpHttpServer.prototype, "isRunning").mockReturnValue(true);
    vi.spyOn(McpHttpServer.prototype, "address").mockReturnValue({ port: 4321 });
    vi.spyOn(McpHttpServer.prototype, "stop").mockResolvedValue(undefined);
    const agent: ScriptedAcpAgent = new ScriptedAcpAgent({
      ...answering(),
      initialize: () => initialized({ mcpCapabilities: { http: true } }),
      "session/prompt": async () => {
        agent.send({ id: "ask", method: "session/request_permission", params: { sessionId: "sess-1", toolCall: { toolCallId: "t1", title: "Act", kind }, options: [{ optionId: "yes", name: "Yes", kind: "allow_once" }, { optionId: "no", name: "No", kind: "reject_once" }] } });
        await vi.waitFor(() => expect(agent.answer("ask")).toBeDefined());
        agent.update(messageChunk("done"));
        return { result: { stopReason: "end_turn" } };
      },
    });
    const spawned: unknown[][] = [];
    const rt = { ...runtime(), spawn: vi.fn((...args: unknown[]) => { spawned.push(args); return agent; }) };
    const p = plugin(rt as never, appWithLocalStorage());
    Object.assign(p.settings, { chatBackend: "acp-cli", acpCommand: "scripted-agent --acp", agentAllowWrites: true });
    const confirmAgentAction = vi.fn(async () => true);
    const turn = async (run: "chat" | "plan") => {
      await p.saveSettings();
      await p.router().acpCli.refresh();
      const runner = await p.cliTurnRunner({ conversationId: "c1", run, model: "", deps: { confirmWrite: async () => true, proposeEdit: async () => "", confirmAgentAction }, transcript: "" });
      return runner.run({ system: "", messages: [{ role: "user", content: "hi" }], model: "", maxTokens: 10 }, { onText: () => undefined });
    };
    return { agent, rt, spawned, confirmAgentAction, turn };
  }

  it("runs a turn in the vault with the chat's tool bridge and the user's answer to a permission request", async () => {
    const { agent, rt, spawned, confirmAgentAction, turn } = acpPlugin("execute");
    expect((await turn("chat")).text).toBe("done");
    expect(spawned[0]!.slice(1, 3)).toEqual([["--acp"], "/vault"]);
    const { cwd, mcpServers } = agent.sent("session/new")[0]!.params;
    expect(cwd).toBe("/vault");
    expect(mcpServers[0].url).toBe("http://127.0.0.1:4321/mcp");
    expect(mcpServers[0].headers[0].value).toMatch(/^Bearer .+/);
    expect(confirmAgentAction).toHaveBeenCalledOnce();
    expect(agent.answer("ask")!.result.outcome.optionId).toBe("yes");
    expect(rt.writeMcpConfigFile).not.toHaveBeenCalled();
  });

  it("refuses a changing action in Plan Mode without asking", async () => {
    const { agent, confirmAgentAction, turn } = acpPlugin("edit");
    await turn("plan");
    expect(confirmAgentAction).not.toHaveBeenCalled();
    expect(agent.answer("ask")!.result.outcome.optionId).toBe("no");
  });
});
