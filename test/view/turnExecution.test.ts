import { App, clearNotices, getNoticeMessages } from "obsidian";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentTurnResult } from "../../src/agent/loop";
import { ChatTurnService } from "../../src/chat/turnService";
import { defaultChatControls } from "../../src/claude/chatControls";
import type { Conversation } from "../../src/conversations/store";
import type { Provider } from "../../src/providers/types";
import { DEFAULT_SETTINGS, type ContextToggles, type PluginSettings } from "../../src/types";
import { ChatSession } from "../../src/view/chat/chatSession";
import { MAX_AUTO_CONTINUATIONS } from "../../src/view/chat/continuation";
import {
  computeTurnExecutionFlags,
  mergePinnedPaths,
  resolveCappedTurnAction,
  TurnExecution,
  type TurnExecutionDeps,
  type TurnExecutionHost,
} from "../../src/view/chat/turnExecution";
import { conversationFakes } from "../fakes/conversations";
import { CHOSEN_MODEL } from "../fakes/modelCatalogs";

interface HarnessOptions {
  settings?: Partial<PluginSettings>;
  backend?: "claude" | "local" | "custom" | "auto" | "claude-cli";
  providerId?: Provider["id"];
  caps?: { cli: boolean; local: boolean };
  toolCapable?: boolean | (() => Promise<boolean>);
  cliAvailable?: boolean;
  cliRefresh?: () => Promise<void>;
  thinking?: boolean;
  showThinking?: boolean;
  agentResult?: AgentTurnResult;
  streamResult?: AgentTurnResult;
  continuationDepth?: number;
}

function createHarness(opts: HarnessOptions = {}) {
  const app = new App();
  (app.workspace as unknown as { getActiveViewOfType(): null; getActiveFile(): null }).getActiveViewOfType = () => null;
  (app.workspace as unknown as { getActiveFile(): null }).getActiveFile = () => null;

  const chooseModel = vi.fn();
  const settings: PluginSettings = {
    ...structuredClone(DEFAULT_SETTINGS),
    model: CHOSEN_MODEL,
    agentModeEnabled: false,
    agentAutoContinue: false,
    context: { activeNote: false, selection: false, linkedNotes: false, searchVault: false },
    ...opts.settings,
  };
  const fakes = conversationFakes({}, settings);
  const turnService = new ChatTurnService();

  const provider: Provider = {
    id: opts.providerId ?? "anthropic",
    label: "Test Provider",
    hasCredentials: () => true,
    stream: vi.fn(async () => undefined),
    complete: vi.fn(async () => ""),
    test: vi.fn(async () => ({ ok: true, detail: "ok" })),
  };
  const caps = {
    agentActions: false,
    claudeControls: true,
    metered: true,
    local: opts.caps?.local ?? false,
    cli: opts.caps?.cli ?? false,
  };
  const cliRefresh = opts.cliRefresh ?? (async () => undefined);
  const router = {
    chatBackend: opts.backend ?? "claude",
    chatProvider: () => ({ provider, model: settings.model }),
    chatCapabilities: () => caps,
    chatToolCapable: typeof opts.toolCapable === "function" ? opts.toolCapable : async () => opts.toolCapable ?? false,
    anthropic: provider,
    claudeCli: { available: () => opts.cliAvailable ?? false, refresh: cliRefresh, hasCredentials: () => false },
    codexCli: { available: () => false, refresh: async () => undefined, hasCredentials: () => false },
    opencodeCli: { available: () => false, refresh: async () => undefined, hasCredentials: () => false },
    localFallback: vi.fn(async () => null),
  };

  const chat = new ChatSession({
    writes: () => false,
    setWrites: () => undefined,
    save: async () => undefined,
    notify: () => undefined,
  });
  chat.controls = {
    ...defaultChatControls(settings.model),
    thinking: opts.thinking ?? false,
    showThinking: opts.showThinking ?? false,
  };

  let generation = 1;
  let activeConversationId: string | null = null;
  let contextToggles: ContextToggles = { ...settings.context };
  let attachedPaths: { path: string; kind: "note" | "folder" }[] = [];
  const depth = opts.continuationDepth ?? 0;

  const agentTurn = vi.fn<TurnExecutionDeps["agentTurn"]>(async () => opts.agentResult ?? { text: "agent reply", trace: [] });
  const streamTurn = vi.fn<TurnExecutionDeps["streamTurn"]>(async () => opts.streamResult ?? { text: "stream reply", trace: [] });
  const beginAssistantRender = vi.fn((_wantThinking: boolean) => () => () => undefined);
  const setSending = vi.fn();
  const annotateContext = vi.fn();
  const clearSentMedia = vi.fn();
  const renderInterruptedTurn = vi.fn();
  const resumeInterruptedTurn = vi.fn(async () => undefined);
  const bindPendingProject = vi.fn(async () => undefined);
  const refreshCurrentProject = vi.fn(async () => undefined);
  const renderUserMessage = vi.fn();
  const invalidateCliSession = vi.fn();
  const loadedOntology = vi.fn(async () => null);
  const noteContext = vi.fn<TurnExecutionDeps["noteContext"]>(async () => []);

  const host = {
    conversations: () => fakes.conversations,
    invalidateCliSession,
    loadedOntology,
    router: () => router,
    semantic: () => ({ semanticSearch: async () => [] }),
    settings,
    turnService: () => turnService,
  } as unknown as TurnExecutionHost;

  const deps: TurnExecutionDeps = {
    pastedImagesReady: () => true,
    draftGeneration: () => generation,
    consumeDraft: vi.fn(),
    conversationId: () => activeConversationId,
    setConversationId: (id) => { activeConversationId = id; },
    resumeCliSessionId: () => null,
    continuationDepth: () => depth,
    setTurnOverrides: vi.fn(),
    attachedMedia: () => [],
    attachedPaths: () => attachedPaths,
    attachedPages: () => [],
    contextToggles: () => contextToggles,
    pageContext: (pages) => [...pages],
    mediaBlocks: vi.fn(async () => []),
    noteContext,
    clearSentMedia,
    bindPendingProject,
    refreshCurrentProject,
    agentTurn,
    streamTurn,
    refreshBackendPill: vi.fn(),
    chooseModel,
    refreshTabTitle: vi.fn(),
    setSending,
    clearInterruptedTurnRow: vi.fn(),
    renderRegeneratedHistory: vi.fn(),
    renderUserMessage,
    annotateContext,
    beginAssistantRender,
    renderInterruptedTurn,
    resumeInterruptedTurn,
  };

  const execution = new TurnExecution(app, host, chat, deps);
  return {
    app,
    settings,
    fakes,
    turnService,
    router,
    caps,
    chat,
    deps,
    execution,
    spies: {
      chooseModel,
      agentTurn,
      streamTurn,
      beginAssistantRender,
      setSending,
      annotateContext,
      clearSentMedia,
      renderInterruptedTurn,
      resumeInterruptedTurn,
      bindPendingProject,
      refreshCurrentProject,
      renderUserMessage,
      invalidateCliSession,
      loadedOntology,
      noteContext,
    },
    bumpGeneration: () => { generation += 1; },
    setConversationId: (id: string | null) => { activeConversationId = id; },
    getConversationId: () => activeConversationId,
    setAttachedPaths: (paths: { path: string; kind: "note" | "folder" }[]) => { attachedPaths = paths; },
    setContextToggles: (toggles: ContextToggles) => { contextToggles = toggles; },
  };
}

beforeEach(() => {
  clearNotices();
});

describe("a chat without a chosen model", () => {
  it.each(["anthropic", "claude-cli", "openai-compat"] as const)("opens the model picker instead of sending on %s", async (providerId) => {
    const h = createHarness({ settings: { model: "" }, providerId, caps: { cli: providerId === "claude-cli", local: false } });
    expect(await h.execution.run("hello")).toBe(false);
    expect(h.spies.chooseModel).toHaveBeenCalledOnce();
    expect(getNoticeMessages()).toEqual(["Choose a model for this chat, then send again."]);
    expect(h.fakes.conversations.list()).toEqual([]);
  });

  it("sends when the turn names its own model", async () => {
    const h = createHarness({ settings: { model: "" } });
    expect(await h.execution.run("hello", undefined, undefined, { model: CHOSEN_MODEL })).toBe(true);
    expect(h.spies.chooseModel).not.toHaveBeenCalled();
  });

  it.each(["ollama", "openai-compat"] as const)("preserves the draft on %s when only the template names a model", async (providerId) => {
    const backend = providerId === "ollama" ? "local" : "custom";
    const h = createHarness({ backend, settings: { chatBackend: backend, model: "" }, providerId, caps: { cli: false, local: true } });
    expect(await h.execution.run("hello", undefined, undefined, { model: "template-model" })).toBe(false);
    expect(h.spies.chooseModel).toHaveBeenCalledOnce();
    expect(h.deps.consumeDraft).not.toHaveBeenCalled();
    expect(h.spies.streamTurn).not.toHaveBeenCalled();
    expect(h.fakes.conversations.list()).toEqual([]);
  });
});

describe("mergePinnedPaths", () => {
  it("deduplicates project-pinned notes against explicitly attached paths and repeated pinned entries", () => {
    const result = mergePinnedPaths(
      ["Notes/Alpha.md", "Notes/Beta.md", "Notes/Alpha.md", "Notes/Gamma.md"],
      [{ path: "Notes/Beta.md", kind: "note" }, { path: "Projects", kind: "folder" }],
    );
    expect(result).toEqual([
      { path: "Notes/Alpha.md", kind: "note" },
      { path: "Notes/Gamma.md", kind: "note" },
    ]);
  });

  it("returns an empty array when project has no pinned notes", () => {
    expect(mergePinnedPaths(undefined, [{ path: "Notes/A.md", kind: "note" }])).toEqual([]);
    expect(mergePinnedPaths([], [{ path: "Notes/A.md", kind: "note" }])).toEqual([]);
  });
});

describe("computeTurnExecutionFlags", () => {
  it.each([
    {
      name: "Claude direct turn with thinking shown",
      input: { agentActive: false, caps: { cli: false, local: false }, controls: { thinking: true, showThinking: true } },
      expected: { agentRoute: false, wantThinking: true, startedOnLocal: false },
    },
    {
      name: "local direct turn hides thinking even when controls enable it",
      input: { agentActive: false, caps: { cli: false, local: true }, controls: { thinking: true, showThinking: true } },
      expected: { agentRoute: false, wantThinking: false, startedOnLocal: true },
    },
    {
      name: "local agent turn uses agentRoute and honors thinking visibility",
      input: { agentActive: true, caps: { cli: false, local: true }, controls: { thinking: true, showThinking: true } },
      expected: { agentRoute: true, wantThinking: true, startedOnLocal: true },
    },
    {
      name: "CLI backend forces agentRoute and honors thinking visibility",
      input: { agentActive: false, caps: { cli: true, local: false }, controls: { thinking: true, showThinking: true } },
      expected: { agentRoute: true, wantThinking: true, startedOnLocal: false },
    },
    {
      name: "thinking off suppresses wantThinking in agent mode",
      input: { agentActive: true, caps: { cli: false, local: false }, controls: { thinking: false, showThinking: true } },
      expected: { agentRoute: true, wantThinking: false, startedOnLocal: false },
    },
    {
      name: "showThinking off suppresses wantThinking on Claude direct turn",
      input: { agentActive: false, caps: { cli: false, local: false }, controls: { thinking: true, showThinking: false } },
      expected: { agentRoute: false, wantThinking: false, startedOnLocal: false },
    },
  ])("$name", ({ input, expected }) => {
    expect(computeTurnExecutionFlags(input)).toEqual(expected);
  });
});

describe("resolveCappedTurnAction", () => {
  const makeCappedConversation = (continuationDepth: number, state: "capped" | "interrupted" = "capped"): Conversation => ({
    id: "conv-1",
    title: "Task",
    createdAt: 1,
    updatedAt: 1,
    messages: [{ role: "user", content: "Do work" }],
    activeTurn: {
      id: "turn-1",
      state,
      backend: "claude",
      model: CHOSEN_MODEL,
      mode: "act",
      createdAt: 1,
      updatedAt: 1,
      userMessageIndex: 0,
      continuationDepth,
    },
  });

  it("returns null when outcome is not capped or view switched to a different conversation", () => {
    const conv = makeCappedConversation(0);
    expect(resolveCappedTurnAction({
      outcome: { text: "done", trace: [] },
      turnConversationId: "conv-1",
      activeConversationId: "conv-1",
      conversations: [conv],
      autoContinueEnabled: true,
    })).toBeNull();
    expect(resolveCappedTurnAction({
      outcome: { text: "partial", trace: [], capped: true },
      turnConversationId: "conv-1",
      activeConversationId: "conv-other",
      conversations: [conv],
      autoContinueEnabled: true,
    })).toBeNull();
  });

  it("gates auto-continue by setting and MAX_AUTO_CONTINUATIONS depth limit", () => {
    const belowCap = makeCappedConversation(MAX_AUTO_CONTINUATIONS - 1);
    const atCap = makeCappedConversation(MAX_AUTO_CONTINUATIONS);
    expect(resolveCappedTurnAction({
      outcome: { text: "partial", trace: [], capped: true },
      turnConversationId: "conv-1",
      activeConversationId: "conv-1",
      conversations: [belowCap],
      autoContinueEnabled: true,
    })).toEqual({ conversation: belowCap, autoContinue: true });

    expect(resolveCappedTurnAction({
      outcome: { text: "partial", trace: [], capped: true },
      turnConversationId: "conv-1",
      activeConversationId: "conv-1",
      conversations: [belowCap],
      autoContinueEnabled: false,
    })).toEqual({ conversation: belowCap, autoContinue: false });

    expect(resolveCappedTurnAction({
      outcome: { text: "partial", trace: [], capped: true },
      turnConversationId: "conv-1",
      activeConversationId: "conv-1",
      conversations: [atCap],
      autoContinueEnabled: true,
    })).toEqual({ conversation: atCap, autoContinue: false });
  });
});

describe("TurnExecution", () => {
  it("merges project-pinned notes into gathered context without duplicating already-attached notes", async () => {
    const h = createHarness();
    await h.app.vault.create("Notes/Shared.md", "Shared note body");
    await h.app.vault.create("Notes/Pinned.md", "Pinned note body");

    h.chat.project = {
      id: "Claude/Projects/Launch.md",
      name: "Launch",
      folder: null,
      pinned: ["Notes/Shared.md", "Notes/Pinned.md"],
      instructions: "",
      source: "note",
    };
    h.setAttachedPaths([{ path: "Notes/Shared.md", kind: "note" }]);
    h.spies.noteContext.mockResolvedValue([
      { path: "Notes/Shared.md", content: "Shared note body" },
    ]);

    const cachedReadSpy = vi.spyOn(h.app.vault, "cachedRead");
    const setTurnContextSpy = vi.spyOn(h.fakes.conversations, "setTurnContext");
    const started = await h.execution.run("Review launch docs");

    expect(started).toBe(true);
    expect(cachedReadSpy).toHaveBeenCalledTimes(1);
    expect(cachedReadSpy.mock.calls[0][0].path).toBe("Notes/Pinned.md");
    expect(setTurnContextSpy).toHaveBeenCalledOnce();
    const sources = setTurnContextSpy.mock.calls[0][2];
    expect(sources).toEqual(["2 attached"]);
    expect(h.spies.annotateContext).toHaveBeenCalledWith(["2 attached"]);
    expect(h.spies.streamTurn).toHaveBeenCalledOnce();
    const prompt = String(h.spies.streamTurn.mock.calls[0][1][0].content);
    expect(prompt.match(/Attached: Notes\/Shared\.md/g)).toHaveLength(1);
    expect(prompt.match(/Attached: Notes\/Pinned\.md/g)).toHaveLength(1);
    expect(prompt).toContain("Shared note body");
    expect(prompt).toContain("Pinned note body");
  });

  it.each([
    ["partial text on a direct turn", false, "Partial", "The model declined this request (category: reasoning extraction). Declined. Select Regenerate to try again, or rephrase the question."],
    ["no text on an agent turn", true, "", "The model declined this request (category: reasoning extraction). Declined. Rephrase the question and send it again, or pick another model."],
  ])("shows a refusal notice for %s", async (_name, agent, text, notice) => {
    const result: AgentTurnResult = { text, trace: [], refusal: { category: "reasoning_extraction", explanation: "Declined." } };
    const h = createHarness({ settings: { agentModeEnabled: agent }, toolCapable: agent, agentResult: result, streamResult: result });
    const notices: string[] = [];
    let settled: AgentTurnResult | undefined;
    h.deps.beginAssistantRender = () => (conversationId, turnService) => turnService.subscribe(conversationId, (message) => {
      for (const event of message.kind === "replay" ? message.events : [message]) {
        if (event.kind === "notice") notices.push(event.text);
        if (event.kind === "done") settled = event.result;
      }
    });
    await h.execution.run("Question");
    expect(notices).toEqual([notice]);
    expect(settled?.text).toBe(text);
  });

  it("rolls back currentTurn, unregisters, interrupts, and notifies when setTurnContext throws", async () => {
    const h = createHarness();
    const unregisterSpy = vi.fn();
    vi.spyOn(h.fakes.conversations, "registerTurn").mockReturnValue(unregisterSpy);
    const interruptSpy = vi.spyOn(h.fakes.conversations, "interruptTurn");
    vi.spyOn(h.fakes.conversations, "setTurnContext").mockRejectedValue(new Error("disk full"));
    const startSpy = vi.spyOn(h.turnService, "start");

    const accepted = vi.fn();
    const result = await h.execution.run("Save this", undefined, undefined, { submission: { current: () => true, accepted } });

    expect(result).toBe(true);
    expect(accepted).toHaveBeenCalledOnce();
    expect(interruptSpy).toHaveBeenCalledOnce();
    expect(interruptSpy.mock.calls[0][3]).toBe("Couldn't save this request's context, so it was not sent: disk full");
    expect(unregisterSpy).toHaveBeenCalledOnce();
    expect(h.chat.turn.currentTurn).toBeNull();
    expect(h.chat.turn.unregisterCurrentTurn).toBeNull();
    expect(h.spies.setSending).toHaveBeenLastCalledWith(false);
    expect(startSpy).not.toHaveBeenCalled();
    expect(getNoticeMessages()).toContain("Couldn't save this request's context, so it was not sent: disk full");
  });

  it("stops cleanly without interrupting or starting turnService when setTurnContext returns false", async () => {
    const h = createHarness();
    const unregister = vi.fn();
    vi.spyOn(h.fakes.conversations, "registerTurn").mockReturnValue(unregister);
    const interruptSpy = vi.spyOn(h.fakes.conversations, "interruptTurn");
    vi.spyOn(h.fakes.conversations, "setTurnContext").mockResolvedValue(false);
    const startSpy = vi.spyOn(h.turnService, "start");

    const result = await h.execution.run("Stale context write");

    expect(result).toBe(true);
    expect(interruptSpy).not.toHaveBeenCalled();
    expect(startSpy).not.toHaveBeenCalled();
    expect(unregister).toHaveBeenCalledOnce();
    expect(h.chat.turn.currentTurn).toBeNull();
    expect(h.chat.turn.unregisterCurrentTurn).toBeNull();
    expect(h.spies.setSending).toHaveBeenLastCalledWith(false);
  });

  it("does not clobber a newer currentTurn if setTurnContext rejects after turn ownership moved on", async () => {
    const h = createHarness();
    const unregisterSpy = vi.fn();
    vi.spyOn(h.fakes.conversations, "registerTurn").mockReturnValue(unregisterSpy);
    const interruptSpy = vi.spyOn(h.fakes.conversations, "interruptTurn");
    vi.spyOn(h.fakes.conversations, "setTurnContext").mockImplementation(async () => {
      h.chat.turn.currentTurn = { conversationId: "other-conv", turnId: "newer-turn" };
      throw new Error("storage locked");
    });

    await h.execution.run("First turn");

    expect(interruptSpy).toHaveBeenCalledOnce();
    expect(unregisterSpy).toHaveBeenCalledOnce();
    expect(h.chat.turn.currentTurn).toEqual({ conversationId: "other-conv", turnId: "newer-turn" });
    expect(h.spies.setSending).toHaveBeenCalledTimes(1);
    expect(h.spies.setSending).toHaveBeenCalledWith(true);
  });

  it("short-circuits before beginTurn when draft generation changes during preflight", async () => {
    const onRefresh = vi.fn();
    const h = createHarness({
      backend: "claude-cli",
      caps: { cli: false, local: false },
      cliAvailable: true,
      cliRefresh: async () => { onRefresh(); },
    });
    onRefresh.mockImplementation(() => h.bumpGeneration());
    const beginSpy = vi.spyOn(h.fakes.conversations, "beginTurn");
    const accepted = vi.fn();

    const result = await h.execution.run("Stale preflight", undefined, undefined, { submission: { current: () => true, accepted } });

    expect(result).toBe(false);
    expect(beginSpy).not.toHaveBeenCalled();
    expect(accepted).not.toHaveBeenCalled();
    expect(h.spies.streamTurn).not.toHaveBeenCalled();
  });

  it("short-circuits before beginTurn when selected model changes during preflight", async () => {
    const onRefresh = vi.fn();
    const h = createHarness({
      backend: "claude-cli",
      settings: { chatBackend: "claude-cli", claudeCodeModel: CHOSEN_MODEL },
      caps: { cli: false, local: false },
      cliAvailable: true,
      cliRefresh: async () => { onRefresh(); },
    });
    onRefresh.mockImplementation(() => { h.settings.claudeCodeModel = "claude-opus-4-6"; });
    const beginSpy = vi.spyOn(h.fakes.conversations, "beginTurn");

    const result = await h.execution.run("Model switched mid-preflight");

    expect(result).toBe(false);
    expect(beginSpy).not.toHaveBeenCalled();
    expect(h.spies.streamTurn).not.toHaveBeenCalled();
  });

  it("short-circuits before acceptance and interrupts the saved turn when chat switches during bindPendingProject", async () => {
    const h = createHarness();
    const interruptSpy = vi.spyOn(h.fakes.conversations, "interruptTurn");
    const startSpy = vi.spyOn(h.turnService, "start");
    h.spies.bindPendingProject.mockImplementation(async () => { h.bumpGeneration(); });
    const accepted = vi.fn();

    const result = await h.execution.run("Switched away", undefined, undefined, { submission: { current: () => true, accepted } });

    expect(result).toBe(false);
    expect(accepted).not.toHaveBeenCalled();
    expect(h.spies.setSending).not.toHaveBeenCalledWith(true);
    expect(interruptSpy).toHaveBeenCalledOnce();
    expect(startSpy).not.toHaveBeenCalled();
    expect(getNoticeMessages().some((m) => m.includes("switched chats"))).toBe(true);
  });

  it("short-circuits after acceptance when stopped via registerTurn while checking tool capability", async () => {
    let stopTurn!: () => void;
    const h = createHarness({
      toolCapable: async () => {
        stopTurn();
        return true;
      },
    });
    const origRegister = h.fakes.conversations.registerTurn.bind(h.fakes.conversations);
    vi.spyOn(h.fakes.conversations, "registerTurn").mockImplementation((convId, turnId, cb) => {
      stopTurn = cb;
      return origRegister(convId, turnId, cb);
    });
    const setContextSpy = vi.spyOn(h.fakes.conversations, "setTurnContext");
    const startSpy = vi.spyOn(h.turnService, "start");

    const result = await h.execution.run("Stop mid-flight");

    expect(result).toBe(true);
    expect(h.chat.turn.currentTurn).toBeNull();
    expect(h.chat.turn.unregisterCurrentTurn).toBeNull();
    expect(h.spies.setSending).toHaveBeenLastCalledWith(false);
    expect(setContextSpy).not.toHaveBeenCalled();
    expect(startSpy).not.toHaveBeenCalled();
  });

  it("routes agent/CLI turns through agentTurn and local/Claude direct turns through streamTurn with matching wantThinking", async () => {
    const agentHarness = createHarness({
      settings: { agentModeEnabled: true },
      caps: { cli: false, local: true },
      toolCapable: true,
      thinking: true,
      showThinking: true,
    });
    await agentHarness.execution.run("Use tools");
    expect(agentHarness.spies.agentTurn).toHaveBeenCalledOnce();
    expect(agentHarness.spies.streamTurn).not.toHaveBeenCalled();
    expect(agentHarness.spies.beginAssistantRender).toHaveBeenCalledWith(true);

    const cliHarness = createHarness({
      backend: "claude-cli",
      settings: { agentModeEnabled: false },
      caps: { cli: true, local: false },
      toolCapable: false,
      thinking: true,
      showThinking: true,
    });
    await cliHarness.execution.run("Run via CLI");
    expect(cliHarness.spies.agentTurn).toHaveBeenCalledOnce();
    expect(cliHarness.spies.streamTurn).not.toHaveBeenCalled();
    expect(cliHarness.spies.invalidateCliSession).not.toHaveBeenCalled();
    expect(cliHarness.spies.beginAssistantRender).toHaveBeenCalledWith(true);

    const localHarness = createHarness({
      backend: "local",
      providerId: "ollama",
      settings: { agentModeEnabled: false },
      caps: { cli: false, local: true },
      toolCapable: false,
      thinking: true,
      showThinking: true,
    });
    await localHarness.execution.run("Local chat");
    expect(localHarness.spies.streamTurn).toHaveBeenCalledOnce();
    expect(localHarness.spies.streamTurn.mock.calls[0][0]).toBe("local");
    expect(localHarness.spies.agentTurn).not.toHaveBeenCalled();
    expect(localHarness.spies.beginAssistantRender).toHaveBeenCalledWith(false);
  });

  it("renders capped continuation and auto-continues only when enabled, active, and under the depth cap", async () => {
    const autoOn = createHarness({
      settings: { agentModeEnabled: true, agentAutoContinue: true },
      toolCapable: true,
      agentResult: { text: "Partial work", trace: [], capped: true, handoff: "Next step" },
      continuationDepth: 1,
    });
    await autoOn.execution.run("Long task");
    expect(autoOn.spies.renderInterruptedTurn).toHaveBeenCalledOnce();
    expect(autoOn.spies.resumeInterruptedTurn).toHaveBeenCalledOnce();

    const autoOff = createHarness({
      settings: { agentModeEnabled: true, agentAutoContinue: false },
      toolCapable: true,
      agentResult: { text: "Partial work", trace: [], capped: true },
      continuationDepth: 1,
    });
    await autoOff.execution.run("Long task");
    expect(autoOff.spies.renderInterruptedTurn).toHaveBeenCalledOnce();
    expect(autoOff.spies.resumeInterruptedTurn).not.toHaveBeenCalled();

    const atCap = createHarness({
      settings: { agentModeEnabled: true, agentAutoContinue: true },
      toolCapable: true,
      agentResult: { text: "Partial work", trace: [], capped: true },
      continuationDepth: MAX_AUTO_CONTINUATIONS,
    });
    await atCap.execution.run("Already chained enough");
    expect(atCap.spies.renderInterruptedTurn).toHaveBeenCalledOnce();
    expect(atCap.spies.resumeInterruptedTurn).not.toHaveBeenCalled();

    const backgrounded = createHarness({
      settings: { agentModeEnabled: true, agentAutoContinue: true },
      toolCapable: true,
      agentResult: { text: "Partial work", trace: [], capped: true },
    });
    backgrounded.spies.agentTurn.mockImplementation(async () => {
      backgrounded.setConversationId("different-conversation");
      return { text: "Partial work", trace: [], capped: true };
    });
    await backgrounded.execution.run("Switched away while streaming");
    expect(backgrounded.spies.renderInterruptedTurn).not.toHaveBeenCalled();
    expect(backgrounded.spies.resumeInterruptedTurn).not.toHaveBeenCalled();
  });
});
