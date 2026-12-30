import { App, FakeElement, getLastOpenedModal, WorkspaceLeaf } from "obsidian";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActivityStore } from "../../src/activity/store";
import type { AgentTurnHandlers } from "../../src/agent/loop";
import { ChatTurnService } from "../../src/chat/turnService";
import { defaultChatControls } from "../../src/claude/chatControls";
import type { Conversation } from "../../src/conversations/store";
import type ClaudeCompanionPlugin from "../../src/main";
import { DEFAULT_SETTINGS } from "../../src/types";
import { ChatView } from "../../src/view/ChatView";
import type { CompanionChromeDependencies } from "../../src/view/companionChrome";
import { conversationFakes } from "../fakes/conversations";
import { CHOSEN_MODEL, noPrices, reportedCatalogs } from "../fakes/modelCatalogs";

const fakeElement = (): HTMLElement => new FakeElement() as unknown as HTMLElement;

// The shared FakeElement has no `.dataset` (real DOM elements do); ChatView's
// settleTurnRendering() uses it as an idempotency flag. Shim it per-instance so
// a full run() can be driven in a test without touching the shared fake.
const datasets = new WeakMap<object, Record<string, string>>();
Object.defineProperty(FakeElement.prototype, "dataset", {
  configurable: true,
  get(this: object) {
    let d = datasets.get(this);
    if (!d) {
      d = {};
      datasets.set(this, d);
    }
    return d;
  },
});

// TurnRenderer schedules its throttled flush via window.requestAnimationFrame
// (src/view/turnRenderer.ts); the node test env has no DOM, so stub it as
// test/view/turnRenderer.test.ts does.
let rafQueue: Array<() => void>;

beforeEach(() => {
  rafQueue = [];
  window.requestAnimationFrame = ((cb: () => void) => (rafQueue.push(cb), rafQueue.length)) as typeof window.requestAnimationFrame;
});

afterEach(() => {
  delete (window as { requestAnimationFrame?: unknown }).requestAnimationFrame;
});

describe("Chat render lifecycle", () => {
  it("persists the submitted turn before starting backend work", async () => {
    let releasePersist!: () => void;
    const persisted = new Promise<void>((resolve) => { releasePersist = resolve; });
    let beginPersist!: () => void;
    const persisting = new Promise<void>(resolve => { beginPersist = resolve; });
    const stream = vi.fn(async (_request: unknown, handlers: { onDone(text: string): void }) => { handlers.onDone("answer"); });
    const provider = { id: "anthropic", hasCredentials: () => true, stream };
    const settings = {
      ...structuredClone(DEFAULT_SETTINGS),
      agentModeEnabled: false,
      context: { activeNote: false, selection: false, linkedNotes: false, searchVault: false },
    };
    const fakes = conversationFakes({}, settings);
    const turns = fakes.stubTurns();
    turns.begin.mockImplementation(async () => {
      beginPersist();
      await persisted;
      return { conversationId: "conversation-1", turnId: "turn-1" };
    });
    const plugin = {
      settings,
      modelCatalogs: reportedCatalogs, modelPrices: noPrices, router: () => ({
        chatProvider: () => ({ provider, model: CHOSEN_MODEL }),
        chatBackend: "claude",
        chatCapabilities: () => ({ agentActions: false, claudeControls: true, metered: true, local: false, cli: false }),
        chatToolCapable: async () => false,
        anthropic: provider,
        claudeCli: { hasCredentials: () => false, available: () => false },
        localFallback: async () => null,
      }),
      ...fakes.host,
      invalidateCliSession: vi.fn(),
      composeSystemPrompt: () => "system",
      semantic: () => ({ semanticSearch: async () => [] }),
      loadedOntology: vi.fn(async () => null),
      turnService: () => new ChatTurnService(),
    } as unknown as ClaudeCompanionPlugin;
    const view = new ChatView(new WorkspaceLeaf(new App()), plugin);
    const seam = view as unknown as {
      app: { workspace: { getActiveViewOfType?: () => null; getActiveFile?: () => null } };
      controls: ReturnType<typeof defaultChatControls>;
      messagesEl: HTMLElement;
      sendBtn: HTMLButtonElement;
      usageEl: HTMLElement;
      gaugeFillEl: HTMLElement;
      renderer: { renderInto(el: HTMLElement, markdown: string): Promise<void> };
      run(userText: string): Promise<void>;
    };
    seam.controls = defaultChatControls(CHOSEN_MODEL);
    seam.messagesEl = fakeElement();
    seam.sendBtn = fakeElement() as unknown as HTMLButtonElement;
    seam.usageEl = fakeElement();
    seam.gaugeFillEl = fakeElement();
    seam.app.workspace.getActiveViewOfType = () => null;
    seam.app.workspace.getActiveFile = () => null;
    seam.renderer.renderInto =async () => undefined;

    const running = seam.run("Research this");
    await persisting;

    expect(turns.begin).toHaveBeenCalledOnce();
    expect(stream).not.toHaveBeenCalled();
    expect(plugin.invalidateCliSession).not.toHaveBeenCalled();

    releasePersist();
    await running;
    expect(plugin.invalidateCliSession).toHaveBeenCalledWith("conversation-1");
    expect(stream).toHaveBeenCalledOnce();
  });

  it.each([
    [{ linkedNotes: false, searchVault: false }, 0],
    [{ linkedNotes: true, searchVault: false }, 1],
    [{ linkedNotes: false, searchVault: true }, 1],
  ])("loads the ontology for a turn only when linked notes or vault search is on (%o)", async (toggles, calls) => {
    const stream = vi.fn(async (_request: unknown, handlers: { onDone(text: string): void }) => { handlers.onDone("answer"); });
    const provider = { id: "anthropic", hasCredentials: () => true, stream };
    const settings = {
      ...structuredClone(DEFAULT_SETTINGS),
      agentModeEnabled: false,
      context: { activeNote: false, selection: false, ...toggles },
    };
    const fakes = conversationFakes({}, settings);
    fakes.stubTurns();
    const plugin = {
      settings,
      modelCatalogs: reportedCatalogs, modelPrices: noPrices, router: () => ({
        chatProvider: () => ({ provider, model: CHOSEN_MODEL }),
        chatBackend: "claude",
        chatCapabilities: () => ({ agentActions: false, claudeControls: true, metered: true, local: false, cli: false }),
        chatToolCapable: async () => false,
        anthropic: provider,
        claudeCli: { hasCredentials: () => false, available: () => false },
        localFallback: async () => null,
      }),
      ...fakes.host,
      invalidateCliSession: vi.fn(),
      composeSystemPrompt: () => "system",
      semantic: () => ({ semanticSearch: async () => [] }),
      loadedOntology: vi.fn(async () => null),
      turnService: () => new ChatTurnService(),
    } as unknown as ClaudeCompanionPlugin;
    const view = new ChatView(new WorkspaceLeaf(new App()), plugin);
    const seam = view as unknown as {
      app: { workspace: { getActiveViewOfType?: () => null; getActiveFile?: () => null } };
      controls: ReturnType<typeof defaultChatControls>;
      messagesEl: HTMLElement;
      sendBtn: HTMLButtonElement;
      usageEl: HTMLElement;
      gaugeFillEl: HTMLElement;
      renderer: { renderInto(el: HTMLElement, markdown: string): Promise<void> };
      run(userText: string): Promise<void>;
    };
    seam.controls = defaultChatControls(CHOSEN_MODEL);
    seam.messagesEl = fakeElement();
    seam.sendBtn = fakeElement() as unknown as HTMLButtonElement;
    seam.usageEl = fakeElement();
    seam.gaugeFillEl = fakeElement();
    seam.app.workspace.getActiveViewOfType = () => null;
    seam.app.workspace.getActiveFile = () => null;
    seam.renderer.renderInto =async () => undefined;

    await seam.run("Research this");
    expect(stream).toHaveBeenCalledOnce();
    expect(plugin.loadedOntology).toHaveBeenCalledTimes(calls);
  });

  it("keeps a turn running (and persisting) after the view closes, and replays it once on reopen", async () => {
    let streamStarted!: () => void;
    const started = new Promise<void>((resolve) => { streamStarted = resolve; });
    let releaseRest!: (text: string) => void;
    const rest = new Promise<string>((resolve) => { releaseRest = resolve; });
    const stream = vi.fn(async (_request: unknown, h: { onText(t: string): void; onDone(t: string): void }) => {
      h.onText("Hel");
      streamStarted(); // buffered before we close mid-turn below
      h.onText(await rest);
      h.onDone("Hello");
    });
    const provider = { id: "anthropic", hasCredentials: () => true, stream };
    const turnService = new ChatTurnService();
    const settings = {
      ...structuredClone(DEFAULT_SETTINGS),
      agentModeEnabled: false,
      context: { activeNote: false, selection: false, linkedNotes: false, searchVault: false },
    };
    const fakes = conversationFakes({}, settings);
    const turns = fakes.stubTurns();
    const plugin = {
      settings,
      modelCatalogs: reportedCatalogs, modelPrices: noPrices, router: () => ({
        chatProvider: () => ({ provider, model: CHOSEN_MODEL }),
        chatBackend: "claude",
        chatCapabilities: () => ({ agentActions: false, claudeControls: true, metered: true, local: false, cli: false }),
        chatToolCapable: async () => false,
        anthropic: provider,
        claudeCli: { hasCredentials: () => false, available: () => false },
        localFallback: async () => null,
      }),
      ...fakes.host,
      invalidateCliSession: vi.fn(),
      composeSystemPrompt: () => "system",
      semantic: () => ({ semanticSearch: async () => [] }),
      loadedOntology: vi.fn(async () => null),
      turnService: () => turnService,
    } as unknown as ClaudeCompanionPlugin;
    const view = new ChatView(new WorkspaceLeaf(new App()), plugin);
    const seam = view as unknown as {
      app: { workspace: { getActiveViewOfType?: () => null; getActiveFile?: () => null } };
      controls: ReturnType<typeof defaultChatControls>;
      messagesEl: HTMLElement;
      sendBtn: HTMLButtonElement;
      usageEl: HTMLElement;
      gaugeFillEl: HTMLElement;
      renderer: { renderInto(el: HTMLElement, markdown: string): Promise<void> };
      run(userText: string): Promise<void>;
      onClose(): Promise<void>;
      loadConversation(conversation: Conversation): void;
    };
    seam.controls = defaultChatControls(CHOSEN_MODEL);
    seam.messagesEl = fakeElement();
    seam.sendBtn = fakeElement() as unknown as HTMLButtonElement;
    seam.usageEl = fakeElement();
    seam.gaugeFillEl = fakeElement();
    seam.app.workspace.getActiveViewOfType = () => null;
    seam.app.workspace.getActiveFile = () => null;
    seam.renderer.renderInto =async () => undefined;

    const running = seam.run("Hello");
    await started;
    expect(seam.messagesEl.querySelector(".cc-turn-status")?.textContent).toContain("Working");

    // Close mid-turn: unsubscribes, does not stop the turn.
    await seam.onClose();
    expect(turns.complete).not.toHaveBeenCalled();
    expect(turnService.live("conversation-1")).not.toBeNull();

    // Reopen on the same conversation: replay the buffered text, then stream live.
    seam.messagesEl = fakeElement();
    seam.loadConversation({
      id: "conversation-1",
      messages: [{ role: "user", content: "Hello" }],
      activeTurn: { id: "turn-1", state: "running" },
    } as unknown as Conversation);

    releaseRest("lo");
    await running;
    // settleTurnRendering (DOM-only) is fire-and-forget relative to handle.result
    // (persistence) — flush its short renderer.finalize() chain before asserting.
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(turns.complete).toHaveBeenCalledOnce();
    expect(turns.complete.mock.calls[0]?.[2]).toEqual([
      { role: "user", content: "Hello", contextSources: [], contextAttachments: { paths: [], pages: [] } },
      { role: "assistant", content: "Hello" },
    ]);
    const assistantBubbles = (seam.messagesEl as unknown as FakeElement).querySelectorAll(".cc-assistant");
    expect(assistantBubbles.length).toBe(1);
  });

  it("agentTurn resolves an AgentTurnResult error when building the turn runner throws", async () => {
    const provider = { id: "anthropic", stream: async () => undefined };
    const plugin = {
      settings: structuredClone(DEFAULT_SETTINGS),
      modelCatalogs: reportedCatalogs, modelPrices: noPrices, router: () => ({
        chatProvider: () => ({ provider, model: CHOSEN_MODEL }),
        chatCapabilities: () => { throw new Error("router unavailable"); },
      }),
      composeSystemPrompt: () => "system",
      externalMcpTools: async () => [],
      agentTools: () => ({ definitions: () => [], call: async () => "" }),
    } as unknown as ClaudeCompanionPlugin;
    const view = new ChatView(new WorkspaceLeaf(new App()), plugin);
    const seam = view as unknown as {
      controls: ReturnType<typeof defaultChatControls>;
      runners: { agentTurn(messages: [], handlers: AgentTurnHandlers, signal: AbortSignal): Promise<{ text: string; trace: unknown[]; error?: Error }> };
    };
    seam.controls = defaultChatControls(CHOSEN_MODEL);
    const handlers: AgentTurnHandlers = { onText: vi.fn() };

    const result = await seam.runners.agentTurn([], handlers, new AbortController().signal);

    expect(result.text).toBe("");
    expect(result.error?.message).toBe("router unavailable");
  });

  it("does not start a CLI runner after Stop during tool discovery", async () => {
    let finishDiscovery!: () => void;
    const discovery = new Promise<void>((resolve) => { finishDiscovery = resolve; });
    const provider = { id: "claude-cli", stream: async () => undefined };
    const plugin = {
      settings: structuredClone(DEFAULT_SETTINGS),
      modelCatalogs: reportedCatalogs, modelPrices: noPrices, router: () => ({ chatProvider: () => ({ provider, model: CHOSEN_MODEL }) }),
      externalMcpTools: async () => { await discovery; return []; },
      agentTools: () => ({ definitions: () => [] }),
      composeSystemPrompt: () => "system",
    } as unknown as ClaudeCompanionPlugin;
    const view = new ChatView(new WorkspaceLeaf(new App()), plugin);
    const seam = view as unknown as {
      controls: ReturnType<typeof defaultChatControls>;
      runners: {
        agentTurn(messages: [], handlers: AgentTurnHandlers, signal: AbortSignal, conversationId: string): Promise<{ aborted?: boolean }>;
        turnRunnerFor: ReturnType<typeof vi.fn>;
      };
    };
    seam.controls = defaultChatControls(CHOSEN_MODEL);
    view.mode.setCapable(true);
    seam.runners.turnRunnerFor = vi.fn();
    const controller = new AbortController();
    const running = seam.runners.agentTurn([], { onText: vi.fn() }, controller.signal, "c1");
    controller.abort();
    finishDiscovery();
    await expect(running).resolves.toMatchObject({ aborted: true });
    expect(seam.runners.turnRunnerFor).not.toHaveBeenCalled();
  });

  it("falls back to readable text when one stored message cannot render as markdown", async () => {
    const plugin = { settings: structuredClone(DEFAULT_SETTINGS) } as unknown as ClaudeCompanionPlugin;
    const view = new ChatView(new WorkspaceLeaf(new App()), plugin);
    const messagesEl = fakeElement();
    const seam = view as unknown as {
      messagesEl: HTMLElement;
      renderer: { renderInto(element: HTMLElement, markdown: string): Promise<void> };
      renderStoredMessage(message: { role: "assistant"; content: string }): void;
    };
    seam.messagesEl = messagesEl;
    seam.renderer.renderInto =async () => { throw new Error("renderer unavailable"); };

    seam.renderStoredMessage({ role: "assistant", content: "Still readable" });
    await Promise.resolve();
    await Promise.resolve();

    expect(messagesEl.querySelector(".cc-body")?.textContent).toBe("Still readable");
  });

  it("lets the user copy an earlier prompt after reopening a chat", () => {
    const plugin = { settings: structuredClone(DEFAULT_SETTINGS) } as unknown as ClaudeCompanionPlugin;
    const view = new ChatView(new WorkspaceLeaf(new App()), plugin);
    const seam = view as unknown as { messagesEl: HTMLElement; renderer: { renderInto(el: HTMLElement, text: string): Promise<void> }; renderStoredMessage(message: { role: "user"; content: string }): void };
    seam.messagesEl = fakeElement();
    seam.renderer.renderInto =async () => undefined;
    seam.renderStoredMessage({ role: "user", content: "Please revise the note" });
    expect(seam.messagesEl.querySelector(".cc-actions")?.querySelector("button")?.getAttribute("aria-label")).toBe("Copy prompt");
  });

  it("offers to review the saved edit proposal when a conversation is reopened", () => {
    const plugin = { settings: structuredClone(DEFAULT_SETTINGS), turnService: () => new ChatTurnService(), chatProjectFor: async () => null } as unknown as ClaudeCompanionPlugin;
    const view = new ChatView(new WorkspaceLeaf(new App()), plugin);
    const seam = view as unknown as { messagesEl: HTMLElement; sendBtn: HTMLButtonElement; usageEl: HTMLElement; gaugeFillEl: HTMLElement; controls: ReturnType<typeof defaultChatControls>; renderer: { renderInto(el: HTMLElement, text: string): Promise<void> }; updateUsageBar(): void; loadConversation(conversation: Conversation): void };
    seam.messagesEl = fakeElement();
    seam.sendBtn = fakeElement() as unknown as HTMLButtonElement;
    seam.usageEl = fakeElement();
    seam.gaugeFillEl = fakeElement();
    seam.controls = defaultChatControls(CHOSEN_MODEL);
    seam.renderer.renderInto =async () => undefined;
    seam.updateUsageBar = () => undefined;
    seam.loadConversation({
      id: "c1", title: "Revise", createdAt: 1, updatedAt: 2,
      messages: [{ role: "user", content: "Revise A.md" }, { role: "assistant", content: "Draft" }],
      lastEditProposal: { path: "A.md", edits: [{ old_str: "old", new_str: "new" }], proposedAt: 2 },
    });
    expect(seam.messagesEl.querySelector(".cc-edit-recovery")?.querySelector("button")?.textContent).toBe("Review proposed edit");
    expect([...seam.messagesEl.querySelectorAll("button")].some((button) => button.getAttribute("aria-label") === "Regenerate")).toBe(true);
  });

  it("discards a saved edit proposal from its recovery row", async () => {
    const settings = structuredClone(DEFAULT_SETTINGS);
    const fakes = conversationFakes({}, settings);
    const clearProposal = vi.spyOn(fakes.conversations, "clearEditProposal").mockResolvedValue(undefined);
    const plugin = { settings, ...fakes.host } as unknown as ClaudeCompanionPlugin;
    const view = new ChatView(new WorkspaceLeaf(new App()), plugin);
    const seam = view as unknown as { messagesEl: HTMLElement; transcript: { renderRecoverableEdit(conversation: Conversation): void } };
    seam.messagesEl = fakeElement();
    seam.transcript.renderRecoverableEdit({
      id: "c1", title: "Revise", createdAt: 1, updatedAt: 2, messages: [],
      lastEditProposal: { path: "A.md", edits: [{ old_str: "old", new_str: "new" }], proposedAt: 2 },
    });
    const buttons = [...seam.messagesEl.querySelector(".cc-edit-recovery")!.querySelectorAll("button")];
    expect(buttons.map((button) => button.textContent)).toEqual(["Review proposed edit", "Discard"]);
    (buttons[1] as unknown as FakeElement).dispatchEvent({ type: "click" });
    await vi.waitFor(() => expect(clearProposal).toHaveBeenCalledWith("c1"));
    expect(seam.messagesEl.querySelector(".cc-edit-recovery")).toBeNull();
  });

  it("revalidates and applies a recovered edit only after renewed review", async () => {
    const app = new App();
    const file = app.vault.seed("A.md", "alpha beta\n");
    const conversation = {
      id: "c1", title: "Revise", createdAt: 1, updatedAt: 2, messages: [],
      lastEditProposal: { path: "A.md", edits: [{ old_str: "beta", new_str: "gamma" }], proposedAt: 2 },
    } satisfies Conversation;
    const settings = { ...structuredClone(DEFAULT_SETTINGS), inlineDiffEnabled: false };
    const fakes = conversationFakes({ conversations: [conversation] }, settings);
    const clearProposal = vi.spyOn(fakes.conversations, "clearEditProposal").mockResolvedValue(undefined);
    const plugin = {
      settings,
      ...fakes.host,
      invalidateCliSession: vi.fn(),
    } as unknown as ClaudeCompanionPlugin;
    const view = new ChatView(new WorkspaceLeaf(app), plugin);
    const seam = view as unknown as { runners: { reviewLastProposedEdit(conversation: Conversation): Promise<void> } };
    const reviewing = seam.runners.reviewLastProposedEdit(conversation);
    await vi.waitFor(() => expect(getLastOpenedModal()?.titleEl.textContent).toContain("A.md"));
    expect(file._content).toBe("alpha beta\n");
    (getLastOpenedModal()!.contentEl.querySelector(".cc-diff-buttons")!.querySelector("button") as unknown as FakeElement).dispatchEvent({ type: "click" });
    await reviewing;
    expect(file._content).toBe("alpha gamma\n");
    expect(clearProposal).toHaveBeenCalledWith("c1");
  });

  it("names the local provider that actually failed, not always Ollama, in the fallback error hint", async () => {
    const failing = (message: string) => async (): Promise<never> => {
      const err = new Error(message) as Error & { status?: number };
      err.status = 503;
      throw err;
    };
    const claudeProvider = { id: "anthropic", hasCredentials: () => true, stream: failing("fetch failed") };
    const endpointProvider = { id: "openai-compat", hasCredentials: () => true, stream: failing("fetch failed") };
    const settings = { ...structuredClone(DEFAULT_SETTINGS), chatBackend: "auto" as const, agentModeEnabled: false, context: { activeNote: false, selection: false, linkedNotes: false, searchVault: false } };
    const fakes = conversationFakes({}, settings);
    fakes.stubTurns();
    const plugin = {
      settings,
      modelCatalogs: reportedCatalogs, modelPrices: noPrices, router: () => ({
        chatProvider: () => ({ provider: claudeProvider, model: "claude-model" }),
        chatBackend: "auto",
        chatCapabilities: () => ({ agentActions: false, claudeControls: true, metered: true, local: false, cli: false }),
        chatToolCapable: async () => false,
        anthropic: claudeProvider,
        claudeCli: { hasCredentials: () => false, available: () => false },
        localFallback: async () => ({ provider: endpointProvider, model: "local-model" }),
      }),
      composeSystemPrompt: () => "system",
      semantic: () => ({ semanticSearch: async () => [] }),
      loadedOntology: vi.fn(async () => null),
      ...fakes.host,
      invalidateCliSession: vi.fn(),
      turnService: () => new ChatTurnService(),
    } as unknown as ClaudeCompanionPlugin;
    const view = new ChatView(new WorkspaceLeaf(new App()), plugin);
    const seam = view as unknown as {
      app: { workspace: { getActiveViewOfType?: () => null; getActiveFile?: () => null } };
      controls: ReturnType<typeof defaultChatControls>;
      messagesEl: HTMLElement;
      sendBtn: HTMLButtonElement;
      usageEl: HTMLElement;
      gaugeFillEl: HTMLElement;
      renderer: { renderInto(el: HTMLElement, markdown: string): Promise<void> };
      run(userText: string): Promise<void>;
    };
    seam.controls = defaultChatControls(CHOSEN_MODEL);
    seam.messagesEl = fakeElement();
    seam.sendBtn = fakeElement() as unknown as HTMLButtonElement;
    seam.usageEl = fakeElement();
    seam.gaugeFillEl = fakeElement();
    // The fake App's workspace doesn't implement view/file lookups; this test
    // has every context toggle off, so gatherContext only needs them present.
    seam.app.workspace.getActiveViewOfType = () => null;
    seam.app.workspace.getActiveFile = () => null;
    // Bypass Obsidian's real MarkdownRenderer (unavailable in this fake env).
    seam.renderer.renderInto =async () => undefined;

    await seam.run("Summarize my vault in one line.");

    const errorBox = (seam.messagesEl as unknown as FakeElement).querySelector(".cc-error");
    const hint = errorBox?.querySelector(".cc-error-hint")?.textContent ?? "";
    expect(hint).not.toMatch(/ollama/i);
    expect(hint).toMatch(/openai-compatible endpoint/i);
    expect(hint).toMatch(/host/i);
  });

  it("keeps session actions together and routes model controls separately", async () => {
    const app = new App();
    (app.workspace as unknown as { getActiveViewOfType(): null; getActiveFile(): null }).getActiveViewOfType = () => null;
    (app.workspace as unknown as { getActiveFile(): null }).getActiveFile = () => null;
    const chromeDeps: CompanionChromeDependencies = {
      app,
      activity: new ActivityStore(),
      snapshot: () => ({
        chatBackend: "claude", chatModel: CHOSEN_MODEL, agentModeEnabled: false, vaultContextEnabled: true,
        memoryIngestOnSave: false, utilityBackend: "claude", sourceEnrichOnCreate: true,
        sourceInboxFolder: "Clippings", sourceCaptureEnabled: false, clipperStatus: "not-set-up",
        semanticEnabled: true, embeddingEngine: "builtin", embeddingModel: "EmbeddingGemma",
        embeddingHealth: "Ready", indexHealth: "Ready", memoryEnabled: true, memoryFolder: "Memory",
        memoryAutoConsolidate: true, discoveryEnabled: true, researchModel: "chat",
      }),
      save: vi.fn(),
      run: vi.fn(),
      openAllSettings: vi.fn(),
      openDesktopIntegrations: vi.fn(),
    };
    const settings = structuredClone(DEFAULT_SETTINGS);
    const plugin = {
      settings,
      modelCatalogs: reportedCatalogs, modelPrices: noPrices, router: () => ({
        chatBackend: "claude",
        anthropic: { hasCredentials: () => true },
        claudeCli: { hasCredentials: () => false },
        chatCapabilities: () => ({ agentActions: false, claudeControls: true, metered: true, local: false, cli: false }),
        chatToolCapable: async () => false,
        chatReasoningActive: async () => false,
        chatProvider: () => ({ provider: { id: "anthropic" }, model: CHOSEN_MODEL }),
      }),
      mcpStats: () => ({ running: false, port: null, activeRequests: 0, handledRequests: 0 }),
      shell: () => ({ companionChrome: () => chromeDeps }),
      promptTemplates: async () => [],
      ...conversationFakes({}, settings).host,
      secrets: () => ({ available: () => false }),
      composeSystemPrompt: () => "system",
      views: () => ({ companionWorkspaceContext: async () => null }),
    } as unknown as ClaudeCompanionPlugin;
    const view = new ChatView(new WorkspaceLeaf(app), plugin);
    (view as unknown as { containerEl: { style: { setProperty(name: string, value: string): void } } }).containerEl = {
      style: { setProperty: () => undefined },
    };

    await view.onOpen();

    const headerActions = (view.contentEl as unknown as FakeElement).querySelector(".cc-header-actions");
    expect(headerActions).toBeTruthy();
    expect(headerActions?.querySelector(".cc-actions-sep")).toBeNull();

    // Save, session capture, the ingest toggle, and the MCP button all moved out
    // of the header (into the model chip's MCP dot or the overflow menu).
    const primary = headerActions?.querySelector(".cc-header-actions-primary");
    expect(primary).toBeTruthy();
    expect(primary?.querySelectorAll("button").map((b) => b.getAttribute("aria-label"))).toEqual([
      "Sessions",
      "New chat",
      "More actions",
    ]);
    expect(headerActions?.querySelector(".cc-header-actions-state")).toBeNull();
    expect(headerActions?.querySelectorAll(".cc-mcp-btn").length).toBe(0);
  });
});
