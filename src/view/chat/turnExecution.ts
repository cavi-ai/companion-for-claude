import { Platform, type App } from "obsidian";
import { CompanionNotice as Notice } from "../../notice";
import type { ChatViewHost } from "./hosts";
import type { ChatSession } from "./chatSession";
import type { TurnRunners } from "./turnRunners";
import type { DraftStart } from "./draftSubmission";
import { cliEntries } from "./cliEntries";
import { effectiveToggles } from "./contextScope";
import { shouldAutoContinue } from "./continuation";
import { loadMediaBlocks } from "./mediaBlocks";
import { selectedModelValue } from "./modelCatalog";
import type { AgentTurnHandlers, AgentTurnResult } from "../../agent/loop";
import { historyHasMedia, loadHistoryMedia, projectRequestMessages, type HistoryMedia } from "../../chat/mediaHistory";
import type { ChatTurnService } from "../../chat/turnService";
import { rememberTurnContext, rememberTurnMedia, type TurnContextAttachments } from "../../chat/turnSources";
import { preflightTurn, startTurn, turnHistory, turnPersistence, type TurnStart } from "../../chat/turnStart";
import type { ChatControls } from "../../claude/chatControls";
import { cliNotReadyText } from "../../cli/notReady";
import { resolveModelId } from "../../claude/models";
import type { PreparedAttachedNote } from "../../context/attachedNotes";
import type { MediaAttachment } from "../../context/attachments";
import type { AttachedPage } from "../../context/urlContext";
import { gatherContext, type AttachedPath } from "../../context/vaultContext";
import type { Conversation } from "../../conversations/store";
import { projectSearchScope } from "../../projects/model";
import { routeTurn } from "../../providers/chatTurn";
import type { ChatBackend } from "../../providers/fallback";
import { refusalNotice } from "../../providers/refusal";
import type { ContentBlock, Provider } from "../../providers/types";
import { errorMessage } from "../../records";
import type { ChatMessage, ContextToggles } from "../../types";

export type TurnExecutionHost = Pick<
  ChatViewHost,
  | "conversations" | "invalidateCliSession" | "loadedOntology" | "router" | "semantic" | "settings" | "turnService"
>;

export interface TurnRunOptions {
  model?: string;
  context?: Partial<ContextToggles>;
  regenerate?: boolean;
  media?: MediaAttachment[];
  sources?: TurnContextAttachments;
  submission?: DraftStart;
}

export interface TurnExecutionDeps {
  pastedImagesReady(): boolean;
  draftGeneration(): number;
  consumeDraft(conversationId: string | null): void;
  conversationId(): string | null;
  setConversationId(id: string | null): void;
  resumeCliSessionId(): string | null;
  continuationDepth(): number;
  setTurnOverrides(overrides: { model: string | null; maxTokens: number | null }): void;
  attachedMedia(): MediaAttachment[];
  attachedPaths(): AttachedPath[];
  attachedPages(): AttachedPage[];
  contextToggles(): ContextToggles;
  pageContext(pages: readonly AttachedPage[]): AttachedPage[] | null;
  mediaBlocks(media: readonly MediaAttachment[], isCurrent: () => boolean): Promise<ContentBlock[] | null>;
  noteContext(paths: readonly AttachedPath[], isCurrent: () => boolean): Promise<PreparedAttachedNote[] | null>;
  clearSentMedia(sent: MediaAttachment[]): void;
  bindPendingProject(conversationId: string): Promise<void>;
  refreshCurrentProject(): Promise<void>;
  agentTurn: TurnRunners["agentTurn"];
  streamTurn: TurnRunners["streamTurn"];
  refreshBackendPill(): void;
  /** Open the model picker. */
  chooseModel(): void;
  refreshTabTitle(): void;
  setSending(sending: boolean): void;
  clearInterruptedTurnRow(): void;
  renderRegeneratedHistory(messages: ChatMessage[]): void;
  renderUserMessage(text: string, opts: { command: boolean; prompt: string }): void;
  annotateContext(sources: string[]): void;
  beginAssistantRender(wantThinking: boolean): (conversationId: string, turnService: ChatTurnService) => () => void;
  renderInterruptedTurn(conversation: Conversation): void;
  resumeInterruptedTurn(conversation: Conversation): Promise<void>;
}

export interface TurnExecutionFlags {
  agentRoute: boolean;
  wantThinking: boolean;
  startedOnLocal: boolean;
}

export interface CappedTurnAction {
  conversation: Conversation;
  autoContinue: boolean;
}

/** Project-pinned notes join a turn's context without duplicating already-attached paths or repeating entries. */
export function mergePinnedPaths(
  pinned: readonly string[] | undefined,
  attached: readonly AttachedPath[],
): AttachedPath[] {
  if (!pinned?.length) return [];
  const seen = new Set(attached.map((item) => item.path));
  const merged: AttachedPath[] = [];
  for (const path of pinned) {
    if (seen.has(path)) continue;
    seen.add(path);
    merged.push({ path, kind: "note" });
  }
  return merged;
}

/** Derive routing mode and thinking visibility from agent activation, backend capabilities, and chat controls. */
export function computeTurnExecutionFlags(input: {
  agentActive: boolean;
  caps: { cli: boolean; local: boolean };
  controls: Pick<ChatControls, "thinking" | "showThinking">;
}): TurnExecutionFlags {
  const startedOnLocal = input.caps.local;
  const agentRoute = input.agentActive || input.caps.cli;
  const showThinking = !!(input.controls.thinking && input.controls.showThinking);
  const wantThinking = agentRoute ? showThinking : !startedOnLocal && showThinking;
  return { agentRoute, wantThinking, startedOnLocal };
}

/** Decide whether a settled capped turn should show its Continue row and/or chain auto-continue. */
export function resolveCappedTurnAction(input: {
  outcome: AgentTurnResult | undefined;
  turnConversationId: string;
  activeConversationId: string | null;
  conversations: readonly Conversation[];
  autoContinueEnabled: boolean;
}): CappedTurnAction | null {
  if (!input.outcome?.capped || input.activeConversationId !== input.turnConversationId) return null;
  const conversation = input.conversations.find((entry) => entry.id === input.turnConversationId);
  if (!conversation || conversation.activeTurn?.state !== "capped") return null;
  return {
    conversation,
    autoContinue: shouldAutoContinue(input.autoContinueEnabled, conversation.activeTurn),
  };
}

type StartedTurn = Extract<TurnStart, { ok: true }>;

interface PreparedTurn {
  router: ReturnType<TurnExecutionHost["router"]>;
  backend: ChatBackend;
  provider: Provider;
  caps: { cli: boolean; local: boolean };
  before: ChatMessage[];
  hasMedia: boolean;
  media: MediaAttachment[];
  paths: AttachedPath[];
  pages: AttachedPage[];
  blocks: ContentBlock[];
  historyMedia: HistoryMedia;
  notes: PreparedAttachedNote[];
  started: StartedTurn;
}

interface BoundTurn {
  controller: AbortController;
  release: () => void;
  keepCurrent: () => Promise<boolean>;
}

/**
 * Orchestrates one chat turn from preflight and attachment preparation through
 * durable start, context gathering/persistence, backend routing, and capped
 * continuation; it never touches the DOM directly.
 */
export class TurnExecution {
  constructor(
    private app: App,
    private plugin: TurnExecutionHost,
    private chat: ChatSession,
    private deps: TurnExecutionDeps,
  ) {}

  async run(userText: string, display?: string, maxTokens?: number, opts?: TurnRunOptions): Promise<boolean> {
    const prepared = await this.prepareTurn(userText, display, maxTokens, opts);
    if (!prepared) return false;
    const bound = await this.bindStartedTurn(prepared, userText, display, opts);
    if (!bound) return false;
    await this.executeBoundTurn(prepared, bound, userText, display, opts?.context ?? null);
    return true;
  }

  private currentModelSelection(): string {
    return selectedModelValue(
      this.plugin.settings,
      this.chat.controls?.model ?? resolveModelId(this.plugin.settings.model, this.plugin.settings.customModel),
      Platform.isMobile,
    );
  }

  private async prepareTurn(
    userText: string,
    display: string | undefined,
    maxTokens: number | undefined,
    opts: TurnRunOptions | undefined,
  ): Promise<PreparedTurn | null> {
    if (opts?.media === undefined && !this.deps.pastedImagesReady()) return null;
    const generation = this.deps.draftGeneration();
    const isCurrent = (): boolean => this.deps.draftGeneration() === generation;
    const selection = this.currentModelSelection();
    const activeConversationId = this.deps.conversationId();
    const previousConversation = activeConversationId
      ? this.plugin.conversations().list().find((entry) => entry.id === activeConversationId)
      : undefined;
    const previousTurn = previousConversation?.activeTurn;
    const before = previousConversation && previousTurn?.regenerating && previousTurn.state !== "running"
      ? previousConversation.messages
      : this.chat.messages;
    const history = this.deps.resumeCliSessionId()
      ? []
      : turnHistory({ messages: before, previousTurn, regenerate: !!opts?.regenerate }).messages;
    const media = opts?.media ?? [...this.deps.attachedMedia()];
    const paths = opts?.sources?.paths ?? [...this.deps.attachedPaths()];
    const selectedPages = opts?.sources?.pages ?? [...this.deps.attachedPages()];
    const modelOverride = opts?.model ?? null;
    this.deps.setTurnOverrides({ model: modelOverride, maxTokens: maxTokens ?? null });
    this.chat.turn.lastBuffer = ""; // never let a previous turn's partial leak into this one
    this.deps.refreshBackendPill();

    const router = this.plugin.router();
    const backend = router.chatBackend;
    const hasMedia = media.length > 0 || historyHasMedia(history);
    const preflight = await preflightTurn({
      backend,
      hasMedia,
      modelOverride,
      chatProvider: () => router.chatProvider(),
      chatCapabilities: () => router.chatCapabilities(),
      anthropicHasCredentials: () => router.anthropic.hasCredentials(),
      cliSignIn: () => {
        const entry = cliEntries(router).find((e) => e.backend.id === backend);
        return entry
          ? { label: entry.backend.label, notReadyText: () => cliNotReadyText(entry.backend, entry.provider.probe?.()), available: () => entry.provider.available(), refresh: () => entry.provider.refresh() }
          : null;
      },
    });
    if (!isCurrent() || selection !== this.currentModelSelection()) return null;
    if (!preflight.ok) {
      new Notice(preflight.notice);
      if (preflight.needsModel) this.deps.chooseModel();
      return null;
    }
    const { provider, model, caps } = preflight;
    if (preflight.reprobed) this.deps.refreshBackendPill();

    const pages = this.deps.pageContext(selectedPages);
    if (!pages) return null;
    const blocks = media.length ? await this.deps.mediaBlocks(media, isCurrent) : [];
    if (!blocks || !isCurrent()) return null;
    let historyMedia: HistoryMedia;
    try {
      historyMedia = await loadHistoryMedia(history, (items) => loadMediaBlocks(this.app, items));
    } catch (error) {
      if (isCurrent()) new Notice(`Request not sent. ${errorMessage(error)}`);
      return null;
    }
    if (!isCurrent()) return null;
    const notes = paths.length ? await this.deps.noteContext(paths, isCurrent) : [];
    if (!notes || !isCurrent()) return null;

    const started = await startTurn(
      (conversationId, messages, input) => this.plugin.conversations().beginTurn(conversationId, messages, input),
      {
        conversationId: this.deps.conversationId(),
        messages: before,
        previousTurn,
        user: {
          content: userText,
          media: rememberTurnMedia(media),
          contextAttachments: rememberTurnContext(paths, pages),
          ...(display !== undefined ? { display } : {}),
        },
        backend,
        model: modelOverride ?? model,
        mode: this.chat.mode.mode,
        continuationDepth: this.deps.continuationDepth(),
        regenerate: !!opts?.regenerate,
        ownership: {
          current: isCurrent,
          interruptTurn: (...args) => this.plugin.conversations().interruptTurn(...args),
        },
      },
    );
    if (!started.ok) {
      new Notice(started.notice);
      return null;
    }
    return { router, backend, provider, caps, before, hasMedia, media, paths, pages, blocks, historyMedia, notes, started };
  }

  private async bindStartedTurn(
    prepared: PreparedTurn,
    userText: string,
    display: string | undefined,
    opts: TurnRunOptions | undefined,
  ): Promise<BoundTurn | null> {
    const { caps, before, started } = prepared;
    const { turn } = started;
    this.deps.clearInterruptedTurnRow();
    if (!caps.cli) this.plugin.invalidateCliSession(turn.conversationId);
    if (opts?.regenerate) {
      this.deps.renderRegeneratedHistory(started.regenerating ? before : started.messages.slice(0, -1));
    }
    this.chat.messages = started.messages;
    this.deps.consumeDraft(this.deps.conversationId());
    this.deps.setConversationId(turn.conversationId);
    this.deps.refreshTabTitle();
    this.chat.turn.currentTurn = turn;
    const controller = new AbortController();
    this.chat.turn.abort = controller;
    const stop = (): void => {
      controller.abort();
      if (this.chat.turn.currentTurn?.turnId === turn.turnId) {
        this.chat.turn.currentTurn = null;
        this.chat.turn.unregisterCurrentTurn = null;
        this.deps.setSending(false);
      }
    };
    const unregister = this.plugin.conversations().registerTurn(turn.conversationId, turn.turnId, stop);
    this.chat.turn.unregisterCurrentTurn = unregister;
    const release = (): void => { unregister(); stop(); };
    const keepCurrent = (): Promise<boolean> =>
      started.keepCurrent((notice) => {
        release();
        new Notice(notice);
      });

    await this.deps.bindPendingProject(turn.conversationId);
    if (controller.signal.aborted || !(await keepCurrent())) return null;
    await this.deps.refreshCurrentProject();
    if (controller.signal.aborted || !(await keepCurrent())) return null;

    this.deps.setSending(true);
    opts?.submission?.accepted();
    this.chat.turn.turnUsage = [];
    if (!started.regenerating) {
      this.deps.renderUserMessage(display ?? userText, { command: display !== undefined, prompt: userText });
    }
    return { controller, release, keepCurrent };
  }

  private async executeBoundTurn(
    prepared: PreparedTurn,
    bound: BoundTurn,
    userText: string,
    display: string | undefined,
    turnContextOverride: Partial<ContextToggles> | null,
  ): Promise<void> {
    const { router, backend, provider, caps, hasMedia, media, paths, pages, blocks, historyMedia, notes, started } = prepared;
    const { turn, turnMessages } = started;
    const { controller, release, keepCurrent } = bound;
    const isAbortedOrStale = async (): Promise<boolean> => controller.signal.aborted || !(await keepCurrent());

    // Agent mode needs a provider that round-trips tool_use.
    const toolCapable = await router.chatToolCapable();
    if (await isAbortedOrStale()) return;
    this.chat.mode.setCapable(this.plugin.settings.agentModeEnabled && toolCapable);
    const agentActive = this.chat.mode.capable;
    if (this.plugin.settings.agentModeEnabled && !toolCapable && caps.local) {
      new Notice(
        provider.id === "device"
          ? "On-device GPU models support text chat. Agent tools are off for this backend."
          : "The selected local model doesn't support tools, so the agent is off. Pick a tool-capable model in settings → Local models.",
        8000,
      );
    }

    const ctx = await this.gatherAndPersistContext({
      userText,
      agentActive,
      turnContextOverride,
      paths,
      pages,
      notes,
      turn,
      turnMessages,
      release,
      isAbortedOrStale,
    });
    if (!ctx) return;

    const lastTurnMessage = turnMessages[turnMessages.length - 1];
    if (lastTurnMessage) lastTurnMessage.contextSources = [...ctx.sources];
    // Resumed CLI sessions own their history; replaying it can duplicate writes.
    const apiMessages = projectRequestMessages(
      this.deps.resumeCliSessionId() ? this.chat.messages.slice(-1) : this.chat.messages,
      historyMedia,
      blocks,
      ctx.text,
    );
    if (this.deps.conversationId() === turn.conversationId) this.deps.annotateContext(ctx.sources);

    // PDFs/images precede text after transport compatibility has been checked.
    if (media.length > 0) this.deps.clearSentMedia(media);

    const { agentRoute, wantThinking, startedOnLocal } = computeTurnExecutionFlags({
      agentActive,
      caps,
      controls: this.chat.controls,
    });
    const attachRendering = this.deps.beginAssistantRender(wantThinking);
    // ChatTurnService owns routing and persistence after the view closes.
    const coreRun = async (handlers: AgentTurnHandlers, signal: AbortSignal): Promise<AgentTurnResult> => {
      const result = await routeTurn(
        { backend, agent: agentRoute, providerId: provider.id, hasMedia },
        {
          primary: () => agentRoute
            ? this.deps.agentTurn(apiMessages, handlers, signal, turn.conversationId)
            : this.deps.streamTurn(startedOnLocal ? "local" : "claude", apiMessages, handlers, signal),
          localFallback: () => router.localFallback(),
          local: (fallback) => this.deps.streamTurn("local", apiMessages, handlers, signal, fallback),
        },
        handlers,
      );
      if (result.refusal) handlers.onNotice?.(refusalNotice(result.refusal, result.text.trim().length > 0));
      return result;
    };

    // Starting and subscribing must use the same service instance.
    const turnService = this.plugin.turnService();
    this.chat.turn.unregisterCurrentTurn?.();
    this.chat.turn.unregisterCurrentTurn = null;
    const handle = turnService.start(turn.conversationId, {
      turnId: turn.turnId,
      title: display ?? userText,
      run: coreRun,
      ...turnPersistence(this.plugin.conversations(), turn, turnMessages),
      registerTurn: (stop) => this.plugin.conversations().registerTurn(turn.conversationId, turn.turnId, () => {
        controller.abort();
        stop();
        if (this.chat.turn.currentTurn?.turnId === turn.turnId) {
          this.chat.turn.currentTurn = null;
          this.deps.setSending(false);
        }
      }),
    });
    this.chat.turn.turnRenderUnsubscribe = attachRendering(turn.conversationId, turnService);
    const outcome = await handle.result.catch(() => undefined);

    // A capped turn keeps its receipt + handoff: show Continue, or chain the
    // next turn when auto-continue is on — only while this view shows the
    // conversation; a backgrounded turn waits for the user.
    const capped = resolveCappedTurnAction({
      outcome,
      turnConversationId: turn.conversationId,
      activeConversationId: this.deps.conversationId(),
      conversations: this.plugin.conversations().list(),
      autoContinueEnabled: this.plugin.settings.agentAutoContinue,
    });
    if (!capped) return;
    this.deps.renderInterruptedTurn(capped.conversation);
    if (capped.autoContinue) await this.deps.resumeInterruptedTurn(capped.conversation);
  }

  private async gatherAndPersistContext(input: {
    userText: string;
    agentActive: boolean;
    turnContextOverride: Partial<ContextToggles> | null;
    paths: AttachedPath[];
    pages: AttachedPage[];
    notes: PreparedAttachedNote[];
    turn: { conversationId: string; turnId: string };
    turnMessages: ChatMessage[];
    release: () => void;
    isAbortedOrStale: () => Promise<boolean>;
  }): Promise<{ text: string; sources: string[] } | null> {
    // Agent tools replace pre-emptive vault search in the API context.
    const toggles = effectiveToggles(this.deps.contextToggles(), input.turnContextOverride, input.agentActive);
    const pinnedPaths = mergePinnedPaths(this.chat.project?.pinned, input.paths);
    const searchScope = this.chat.project ? projectSearchScope(this.chat.project) : undefined;
    const ontology = toggles.linkedNotes || toggles.searchVault ? await this.plugin.loadedOntology() : null;
    if (await input.isAbortedOrStale()) return null;
    const ctx = await gatherContext(
      this.app,
      this.plugin.settings,
      toggles,
      input.userText,
      (q, k) => this.plugin.semantic().semanticSearch(q, k, searchScope),
      pinnedPaths,
      input.pages,
      searchScope,
      ontology,
      input.notes,
    );
    if (await input.isAbortedOrStale()) return null;
    try {
      if (!(await this.plugin.conversations().setTurnContext(input.turn.conversationId, input.turn.turnId, ctx.sources))) {
        input.release();
        return null;
      }
    } catch (error) {
      const message = `Couldn't save this request's context, so it was not sent: ${errorMessage(error)}`;
      try {
        await this.plugin.conversations().interruptTurn(input.turn.conversationId, input.turn.turnId, input.turnMessages, message);
      } finally { input.release(); }
      new Notice(message);
      return null;
    }
    if (await input.isAbortedOrStale()) return null;
    return ctx;
  }
}
