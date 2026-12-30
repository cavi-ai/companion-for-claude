import { draftContextState } from "./chat/draftContextState";
import { ItemView, MarkdownView, Platform, WorkspaceLeaf, setIcon, type ViewStateResult } from "obsidian";
import type { ChatViewHost } from "./chat/hosts";
import type { ChatMessage, ContextToggles } from "../types";
import { errorMessage } from "../records";
import { continuationFor } from "./chat/continuation";
import { watchAttachmentRenames } from "./chat/attachmentRenames";
import { cliEntries } from "./chat/cliEntries";
import { readTurnMedia, readTurnContext } from "../chat/turnSources";
import { compactMessages, type Conversation } from "../conversations/store";
import { resolveModelId } from "../claude/models";
import { type ChatControls, defaultChatControls } from "../claude/chatControls";
import { SlashMenu } from "./SlashMenu";
import type { ChatModeState } from "./chat/chatMode";
import { ChatSession, type TurnState } from "./chat/chatSession";
import { type AttachedPage } from "../context/urlContext";
import { SKILLS } from "../workflows/skillRegistry.generated";
import { composeSkillPrompt, parseSkillInvocation, skillDisplay } from "../skills/compose";
import { type AttachedPath } from "../context/vaultContext";
import { type MediaAttachment } from "../context/attachments";
import { type AtItem } from "../context/atMention";
import { type ChatProject } from "../projects/model";
import { credentialSetupInputs, needsCredentialSetup } from "../providers/setupState";
import { EMPTY_SESSION, type ReportedUsage, type SessionUsage } from "../usage/tokens";
import type { CompanionWorkspaceCard } from "./companionWorkspace";
import { quickNotice, CompanionNotice as Notice } from "../notice";
import { ComposerContextManager } from "./ComposerContextManager";
import { type AutomaticContextKey } from "./contextManagerModel";
import { HeaderControls } from "./chat/HeaderControls";
import { Composer } from "./chat/Composer";
import { ConversationDrafts } from "./chat/conversationDrafts";
import { DraftSubmission, type DraftStart } from "./chat/draftSubmission";
import { reuseDraft } from "./chat/reuseDraft";
import { pinChatAboveKeyboard } from "./chat/keyboardPin";
import { reserveHostStatusBar } from "./chat/hostInsets";
import { Transcript } from "./chat/Transcript";
import { TurnRunners } from "./chat/turnRunners";
import { TurnExecution, type TurnRunOptions } from "./chat/turnExecution";
import { ChatProjectBinding } from "./chat/projectBinding";
import { SetupCard } from "./chat/SetupCard";
import { SlashRunner } from "./chat/slashRunner";
import { VersionedMarkdownRenderer } from "./chat/markdownRender";

export const CHAT_VIEW_TYPE = "claude-companion-chat";
interface ObsidianAppWithSettings {
  setting?: {
    open?: () => void;
    openTabById?: (id: string) => void;
  };
  commands?: { executeCommandById?: (id: string) => boolean };
}

export class ChatView extends ItemView {
  private header: HeaderControls;
  private get modelLabelEl(): HTMLElement { return this.header.modelLabelEl; }
  private set modelLabelEl(v: HTMLElement) { this.header.modelLabelEl = v; }
  private composer: Composer;
  /** The conversation state the composer, header, and transcript share. */
  readonly chat: ChatSession;
  get mode(): ChatModeState { return this.chat.mode; }
  private get messages(): ChatMessage[] { return this.chat.messages; }
  private set messages(v: ChatMessage[]) { this.chat.messages = v; }
  private transcript: Transcript;
  private runners: TurnRunners;
  private execution: TurnExecution;
  private projects: ChatProjectBinding;
  private slash: SlashRunner;
  private renderer: VersionedMarkdownRenderer;
  private setupCard: SetupCard;
  private get messagesEl(): HTMLElement { return this.transcript.messagesEl; }
  private set messagesEl(v: HTMLElement) { this.transcript.messagesEl = v; }
  private get inputEl(): HTMLTextAreaElement { return this.composer.inputEl; }
  private set inputEl(v: HTMLTextAreaElement) { this.composer.inputEl = v; }
  private get sendBtn(): HTMLButtonElement { return this.composer.sendBtn; }
  private set sendBtn(v: HTMLButtonElement) { this.composer.sendBtn = v; }
  private get usageEl(): HTMLElement { return this.header.usageEl; }
  private set usageEl(v: HTMLElement) { this.header.usageEl = v; }
  private get gaugeFillEl(): HTMLElement { return this.header.gaugeFillEl; }
  private set gaugeFillEl(v: HTMLElement) { this.header.gaugeFillEl = v; }
  private get streaming(): boolean { return this.chat.streaming; }
  private set streaming(v: boolean) { this.chat.streaming = v; }
  private get turn(): TurnState { return this.chat.turn; }
  private get abort(): AbortController | null { return this.turn.abort; }
  private set abort(v: AbortController | null) { this.turn.abort = v; }
  private get currentTurn(): { conversationId: string; turnId: string } | null { return this.turn.currentTurn; }
  private set currentTurn(v: { conversationId: string; turnId: string } | null) { this.turn.currentTurn = v; }
  private get unregisterCurrentTurn(): (() => void) | null { return this.turn.unregisterCurrentTurn; }
  private set unregisterCurrentTurn(v: (() => void) | null) { this.turn.unregisterCurrentTurn = v; }
  /** Detaches this view from the live turn's event stream (does not stop the turn). */
  private get turnRenderUnsubscribe(): (() => void) | null { return this.turn.turnRenderUnsubscribe; }
  private set turnRenderUnsubscribe(v: (() => void) | null) { this.turn.turnRenderUnsubscribe = v; }
  private resumeCliSessionId: string | null = null;
  private resumeAcpScope: string | null = null;
  private continuationDepth = 0;
  private get session(): SessionUsage { return this.turn.session; }
  private set session(v: SessionUsage) { this.turn.session = v; }
  /** Usage for the in-flight turn; folded into the session once on completion. */
  private get _turnUsage(): ReportedUsage[] { return this.turn.turnUsage; }
  private set _turnUsage(v: ReportedUsage[]) { this.turn.turnUsage = v; }
  /** Per-session chat controls (model, thinking, effort, temp, max). */
  private get controls(): ChatControls { return this.chat.controls; }
  private set controls(v: ChatControls) { this.chat.controls = v; }
  private get controlsEl(): HTMLElement { return this.composer.controlsEl; }
  private set controlsEl(v: HTMLElement) { this.composer.controlsEl = v; }
  private get contextManager(): ComposerContextManager { return this.composer.contextManager; }
  private set contextManager(v: ComposerContextManager) { this.composer.contextManager = v; }
  /** Notes/folders explicitly attached via "@" (session-scoped). */
  private get attachedPaths(): AttachedPath[] { return this.composer.attachedPaths; }
  private set attachedPaths(v: AttachedPath[]) { this.composer.attachedPaths = v; }
  /** PDFs/images attached via "@" or paste — cleared after the next send. */
  private get attachedMedia(): MediaAttachment[] { return this.composer.attachedMedia; }
  private set attachedMedia(v: MediaAttachment[]) { this.composer.attachedMedia = v; }
  private get contextToggles(): ContextToggles { return this.composer.contextToggles; }
  private set contextToggles(v: ContextToggles) { this.composer.contextToggles = v; }
  /** Per-turn max-output override (artifact/plan/workflow flows need headroom). */
  private maxTokensOverride: number | null = null;
  private contextStatusInterval: number | null = null;
  private unpinKeyboard: (() => void) | null = null;
  private releaseHostInsets: (() => void) | null = null;
  /** Last visible context-manager state; skip DOM rebuilds when nothing changed. */
  private get lastContextManagerSignature(): string { return this.composer.lastContextManagerSignature; }
  private set lastContextManagerSignature(v: string) { this.composer.lastContextManagerSignature = v; }
  private lastMarkdownView: MarkdownView | null = null;
  private lastMarkdownFilePath: string | null = null;
  /** The last user message text, for the Regenerate action. */
  private get lastUserText(): string { return this.chat.lastUserText; }
  private set lastUserText(v: string) { this.chat.lastUserText = v; }
  /** The last user-bubble display text, when it differs from lastUserText (skill turns). */
  private lastDisplay: string | undefined = undefined;
  private get slashMenu(): SlashMenu { return this.composer.slashMenu; }
  private set slashMenu(v: SlashMenu) { this.composer.slashMenu = v; }
  /** Which trigger ("@" or "#") the open at-menu is currently showing matches for. */
  private get activeMenuTrigger(): "@" | "#" { return this.composer.activeMenuTrigger; }
  private set activeMenuTrigger(v: "@" | "#") { this.composer.activeMenuTrigger = v; }
  /** Per-turn override from a prompt template; reset at the start of each run. */
  private turnModelOverride: string | null = null;
  /** Web pages attached via "Attach page content" (captured markdown). */
  private get attachedPages(): AttachedPage[] { return this.composer.attachedPages; }
  private set attachedPages(v: AttachedPage[]) { this.composer.attachedPages = v; }
  /** The conversation this leaf shows; null for an unstarted "New chat tab". Persisted via getState/setState. */
  private conversationId: string | null = null;
  private readonly drafts = new ConversationDrafts(() => this.composer);
  private readonly submission = new DraftSubmission();

  constructor(
    leaf: WorkspaceLeaf,
    private plugin: ChatViewHost,
  ) {
    super(leaf);
    this.chat = new ChatSession({
      writes: () => plugin.settings.agentAllowWrites,
      setWrites: (on) => { plugin.settings.agentAllowWrites = on; },
      save: () => plugin.saveSettings(),
      notify: (message) => quickNotice(message),
    });
    this.setupCard = new SetupCard({
      plugin,
      cliEntries: (router) => cliEntries(router),
      messagesEl: () => this.messagesEl,
      hasMessages: () => this.messages.length > 0,
      renderEmptyState: () => this.renderEmptyState(),
      refreshModelLabel: () => this.refreshModelLabel(),
      chooseModel: () => this.openModelMenu(),
      openSettings: () => this.openSettings(),
      openWizard: () => {
        const onboarding = (plugin as { onboarding?: () => { openSetupWizard?: () => void } }).onboarding?.();
        if (onboarding?.openSetupWizard) onboarding.openSetupWizard();
        else this.openSettings();
      },
    });
    this.renderer = new VersionedMarkdownRenderer(this.app, this);
    this.slash = new SlashRunner(this.app, plugin, {
      clearInput: () => {
        this.inputEl.value = "";
        this.composer.autosizeInput();
      },
      setDraft: (text) => this.composer.setDraft(text),
      updateUsageBar: () => this.updateUsageBar(),
      submitPrompt: (...args) => this.submitPrompt(...args),
      setCommands: (commands) => {
        this.slashMenu.setCommands(commands);
        this.composer.syncSlashMenu();
      },
      view: {
        newChat: () => this.clearChat(),
        openHistory: () => this.openHistory(),
        save: () => this.distillThisChat(),
        askVault: () => {
          this.enableVaultSearchForChat();
          this.inputEl.value = "";
          this.inputEl.setAttr("placeholder", "Vault search on — ask your question…");
          this.inputEl.focus();
          quickNotice("Vault search on for this chat.");
        },
      },
    });
    this.transcript = new Transcript(this.app, plugin, this.chat, {
      setDraft: (text, send) => reuseDraft(this.app, this.composer, this.drafts, text, () => { this.updateUsageBar(); if (send) void this.onSend(); }),
      reuseDraft: (text, display) => reuseDraft(this.app, this.composer, this.drafts, display && parseSkillInvocation(display, SKILLS) ? display : text),
      prepareWorkspaceQuestion: (...args) => this.prepareWorkspaceQuestion(...args),
      regenerate: (...args) => this.regenerate(...args),
      renderMarkdownInto: (...args) => this.renderer.renderInto(...args),
      renderSetupCard: (parent) => this.setupCard.render(parent),
      renderStreamingArtifactInto: (...args) => this.renderer.renderStreamingArtifactInto(...args),
      resolveMarkdownContextView: () => this.resolveMarkdownContextView(),
      resumeInterruptedTurn: (...args) => this.resumeInterruptedTurn(...args),
      reviewLastProposedEdit: (...args) => this.runners.reviewLastProposedEdit(...args),
      discardLastProposedEdit: (...args) => this.runners.discardLastProposedEdit(...args),
      restoreMediaAfterFailure: (...args) => this.restoreMediaAfterFailure(...args),
      setSending: (...args) => this.setSending(...args),
      setupRequired: (...args) => this.setupRequired(...args),
      submitPrompt: async (text, display) => { await this.submitPrompt(text, display); },
      updateUsageBar: (...args) => this.updateUsageBar(...args),
    });
    this.header = new HeaderControls(this.app, plugin, this.chat, {
      anyContextEnabled: () => this.composer.anyContextEnabled(),
      conversationId: () => this.conversationId,
      refreshTabTitle: () => this.refreshTabTitle(),
      clearChat: (...args) => this.clearChat(...args),
      loadConversation: (...args) => this.loadConversation(...args),
      openSettings: (...args) => this.openSettings(...args),
      renderContextManager: (...args) => this.renderContextManager(...args),
      renderKnobs: () => this.composer.renderKnobs(),
      renderKnobsInto: (parent) => this.composer.renderKnobsInto(parent),
      distillChat: () => this.distillThisChat(),
      draft: () => this.composer.draft(),
      showReasoning: (active, label) => this.composer.showReasoning(active, label),
    });
    this.projects = new ChatProjectBinding(this.app, plugin, this.chat, {
      conversationId: () => this.conversationId,
      showProject: (project) => {
        this.composer.setProjectPill(project);
        this.header.setProjectLabel(project?.name ?? null);
      },
      updateUsageBar: () => this.updateUsageBar(),
    });
    this.runners = new TurnRunners(this.app, plugin, this.chat, {
      turnOverrides: () => ({ model: this.turnModelOverride, maxTokens: this.maxTokensOverride }),
      resumeCliSessionId: () => this.currentResumeCliSessionId(),
      conversationId: () => this.conversationId,
      onWriteGrant: () => this.header.updateWriteGrantPill(),
      renderRecoverableEdit: (conversation) => this.transcript.renderRecoverableEdit(conversation),
      removeEditRecovery: () => this.messagesEl.querySelector(".cc-edit-recovery")?.remove(),
    });
    this.execution = new TurnExecution(this.app, plugin, this.chat, {
      pastedImagesReady: () => this.composer.pastedImages.ready(),
      draftGeneration: () => this.drafts.generation,
      consumeDraft: (conversationId) => this.drafts.consume(conversationId),
      conversationId: () => this.conversationId,
      setConversationId: (id) => { this.conversationId = id; },
      resumeCliSessionId: () => this.currentResumeCliSessionId(),
      continuationDepth: () => this.continuationDepth,
      setTurnOverrides: ({ model, maxTokens }) => {
        this.turnModelOverride = model;
        this.maxTokensOverride = maxTokens;
      },
      attachedMedia: () => this.attachedMedia,
      attachedPaths: () => this.attachedPaths,
      attachedPages: () => this.attachedPages,
      contextToggles: () => this.contextToggles,
      pageContext: (pages) => this.composer.pageContext(pages),
      mediaBlocks: (media, isCurrent) => this.composer.mediaBlocks(media, isCurrent),
      noteContext: (paths, isCurrent) => this.composer.noteContext(paths, isCurrent),
      clearSentMedia: (sent) => {
        for (let i = this.attachedMedia.length - 1; i >= 0; i--) {
          const item = this.attachedMedia[i];
          if (item && sent.includes(item)) this.attachedMedia.splice(i, 1);
        }
        this.renderContextManager();
      },
      bindPendingProject: (conversationId) => this.projects.bindPending(conversationId),
      refreshCurrentProject: () => this.projects.refreshCurrent(),
      agentTurn: (...args) => this.runners.agentTurn(...args),
      streamTurn: (...args) => this.runners.streamTurn(...args),
      refreshBackendPill: () => { void this.refreshBackendPill(); },
      chooseModel: () => this.openModelMenu(),
      refreshTabTitle: () => this.refreshTabTitle(),
      setSending: (sending) => this.setSending(sending),
      clearInterruptedTurnRow: () => this.transcript.clearInterruptedTurnRow(),
      renderRegeneratedHistory: (messages) => {
        this.messagesEl.empty();
        for (const message of messages) this.renderStoredMessage(message);
      },
      renderUserMessage: (text, opts) => this.transcript.renderMessage("user", text, opts),
      annotateContext: (sources) => this.transcript.annotateContext(sources),
      beginAssistantRender: (wantThinking) => {
        const { bubble, body } = this.transcript.createAssistantBubble();
        return (conversationId, turnService) => this.transcript.startTurnRendering(conversationId, bubble, body, wantThinking, turnService);
      },
      renderInterruptedTurn: (conversation) => this.transcript.renderInterruptedTurn(conversation),
      resumeInterruptedTurn: (conversation) => this.resumeInterruptedTurn(conversation),
    });
    this.composer = new Composer(this.app, plugin, this.chat, {
      applyChatFontSize: (...args) => this.applyChatFontSize(...args),
      onModelSelect: (...args) => this.header.onModelSelect(...args),
      refreshCapabilityIndicators: (...args) => this.header.refreshCapabilityIndicators(...args),
      registerDomEvent: (el, type, callback) => this.registerDomEvent(el, type, callback),
      resolveMarkdownContextView: (...args) => this.resolveMarkdownContextView(...args),
      updateUsageBar: (...args) => this.updateUsageBar(...args),
      cachedClaims: () => this.projects.claims(),
      cachedProjects: () => this.projects.projectOptions(),
      mountUsage: (parent) => this.header.mountUsage(parent),
      onSlashCommand: (cmd) => void this.slash.run(cmd),
      pickAtItems: () => (this.activeMenuTrigger === "#" ? this.hashItems() : this.atItems()),
      onAtChoose: (item) => this.onAtChoose(item),
      toggleAutomatic: (key, enabled) => this.toggleAutomaticContext(key, enabled),
      removeSource: (id) => this.removeContextSource(id),
      retrySource: (id) => this.retryContextSource(id),
      addContext: () => this.openContextPicker(),
      onSend: () => void this.onSend(),
      syncSlashMenu: () => this.composer.syncSlashMenu(),
      chooseProject: (id) => this.projects.chooseById(id),
    });
  }

  override getViewType(): string {
    return CHAT_VIEW_TYPE;
  }
  override getDisplayText(): string {
    const conversation = this.conversationId ? this.plugin.conversations().list().find((c) => c.id === this.conversationId) : undefined;
    return conversation?.title ?? "Companion for Claude";
  }
  override getIcon(): string {
    return "sparkles";
  }

  override getState(): Record<string, unknown> { return { ...this.drafts.getState(this.conversationId), ...draftContextState(this.composer, this.plugin.settings.context) }; }
  override async setState(state: unknown, result: ViewStateResult): Promise<void> {
    const raw = (state as { conversationId?: unknown } | null)?.conversationId;
    if (raw === null) {
      // Explicit New chat state overrides onOpen's default conversation.
      this.resetToEmpty();
    } else if (typeof raw === "string") {
      const conversation = this.plugin.conversations().list().find((c) => c.id === raw);
      if (conversation) {
        this.loadConversation(conversation);
      }
      // An unknown id (e.g. a deleted conversation) keeps the current state.
    }
    if (raw === this.conversationId) {
      this.drafts.restore(state, this.conversationId);
      this.updateUsageBar();
    }
    await super.setState(state, result);
  }

  override async onOpen(): Promise<void> {
    const root = this.contentEl;
    this.header.teardown();
    root.empty();
    root.addClass("cc-chat-root"); // scroll/layout root the mobile CSS keys on (see styles.css)
    root.addClass("cc-root");

    // Initialize per-session controls from the settings default model.
    if (!this.controls) {
      this.controls = defaultChatControls(resolveModelId(this.plugin.settings.model, this.plugin.settings.customModel));
    }

    // ---- header ----
    this.header.mount(root, {
      onModelClick: () => this.openModelMenu(),
      onMcpClick: (evt) => this.openMcpMenu(evt),
      onWriteGrantRevoke: () => {
        this.chat.writeGrant = false;
        this.header.updateWriteGrantPill();
        quickNotice("Session write grant revoked — writes will ask again.");
      },
      onNewChat: () => this.clearChat(),
      onHistory: () => this.openHistory(),
      onOverflow: () => this.openOverflowMenu(),
    });
    this.header.updateWriteGrantPill();

    // ---- messages ----
    // Chat controls now live at the bottom (in the composer), so the top stays
    // light and the reading area gets the space.
    this.messagesEl = root.createDiv({ cls: "cc-messages" });

    // ---- composer ----
    this.composer.mount(
      root,
      this.slash.initialCatalog(),
    );
    this.unpinKeyboard?.();
    this.unpinKeyboard = Platform.isMobile ? pinChatAboveKeyboard(root, window) : null;
    this.releaseHostInsets?.();
    this.releaseHostInsets = Platform.isMobile ? null : reserveHostStatusBar(root, (listener) => {
      const ref = this.app.workspace.on("layout-change", listener);
      return () => this.app.workspace.offref(ref);
    });
    this.renderContextManager();

    // User templates: load now, refresh when a note in the folder changes.
    this.slash.watch((ref) => this.registerEvent(ref));
    watchAttachmentRenames(this.app.vault, this.composer, (ref) => this.registerEvent(ref));

    this.projects.watch((ref) => this.registerEvent(ref));
    this.transcript.watchWorkspace((ref) => this.registerEvent(ref));
    this.applyChatFontSize();
    this.refreshModelLabel();
    void this.refreshBackendPill();
    void this.refreshContextStatus();
    if (this.contextStatusInterval !== null) window.clearInterval(this.contextStatusInterval);
    let tick = 0;
    this.contextStatusInterval = window.setInterval(() => {
      tick++;
      void this.refreshContextStatus();
      // The backend pill needs a network probe (localAvailable) — every ~10s
      // is fresh enough without hammering a dead host with 2s timeouts.
      if (tick % 5 === 0) void this.refreshBackendPill();
    }, 2000);
    // Resume the last active conversation if one was persisted; else empty state.
    const active = this.plugin.conversations().getActive();
    if (active && active.messages.length > 0) {
      this.loadConversation(active);
    } else {
      this.renderEmptyState();
    }
    this.updateUsageBar();
  }

  /** Replace the panel contents with a stored conversation and render it. */
  loadConversation(conversation: Conversation): void {
    this.detachTurnRendering();
    this.drafts.switchTo(this.conversationId, conversation.id);
    this.conversationId = conversation.id;
    this.projects.forget();
    void this.projects.refreshCurrent();
    this.session = { ...EMPTY_SESSION };
    this.messages = compactMessages(conversation.messages);
    const lastUser = [...this.messages].reverse().find((message) => message.role === "user");
    this.lastUserText = lastUser?.content ?? "";
    this.lastDisplay = lastUser?.display;
    this.messagesEl.empty();
    if (this.messages.length === 0) {
      this.renderEmptyState();
    } else {
      for (const m of this.messages) this.renderStoredMessage(m);
      const live = this.plugin.turnService().live(conversation.id);
      if (live) this.attachLiveTurn(conversation.id, live.turnId);
      else if (conversation.activeTurn) this.transcript.renderInterruptedTurn(conversation);
      this.transcript.renderRecoverableEdit(conversation);
    }
    this.updateUsageBar();
    this.transcript.jumpToBottom();
    this.refreshTabTitle();
  }

  /** Ask Obsidian to re-read getDisplayText() so the tab header follows the active conversation's title. */
  private refreshTabTitle(): void {
    this.header.refreshSessionTitle();
    (this.leaf as { updateHeader?: () => void }).updateHeader?.();
  }

  /** Reattach to a turn already running elsewhere: replay its buffer, then stream live. */
  private attachLiveTurn(conversationId: string, turnId: string): void {
    this.currentTurn = { conversationId, turnId };
    this.setSending(true);
    this._turnUsage = [];
    const { bubble, body } = this.transcript.createAssistantBubble();
    const wantThinking = !!(this.controls?.thinking && this.controls?.showThinking);
    this.turnRenderUnsubscribe = this.transcript.startTurnRendering(conversationId, bubble, body, wantThinking, this.plugin.turnService());
  }

  /** Unsubscribe from the live turn's events without stopping it, and reset this view's send-state. */
  private detachTurnRendering(): void {
    this.turnRenderUnsubscribe?.();
    this.turnRenderUnsubscribe = null;
    this.unregisterCurrentTurn = null;
    this.currentTurn = null;
    this.abort = null;
    this.streaming = false;
    this.setSending(false);
  }

  private renderStoredMessage(m: ChatMessage): void { return this.transcript.renderStoredMessage(m); }

  /** Clear the panel to its empty state without altering stored history. */
  resetToEmpty(): void {
    this.detachTurnRendering();
    this.drafts.switchTo(this.conversationId, null);
    this.conversationId = null;
    this.projects.forget();
    this.messages = [];
    this.session = { ...EMPTY_SESSION };
    this.messagesEl.empty();
    this.renderEmptyState();
    this.updateUsageBar();
    this.refreshTabTitle();
  }

  openHistory(): void { return this.header.openHistory(); }

  /** Distill this chat into a summary note, then file it into session memory when that is on. */
  async distillThisChat(): Promise<void> {
    if (this.conversationId === null || this.messages.length === 0) {
      new Notice("Nothing to distill yet.");
      return;
    }
    const path = await this.plugin.sessionActions().distill(this.conversationId);
    if (path !== null && this.plugin.settings.memoryEnabled && this.plugin.settings.memoryIngestOnSave) {
      await this.plugin.memory().captureConversation(this.messages);
    }
  }

  private updateUsageBar(): void { return this.header.updateUsageBar(); }

  override async onClose(): Promise<void> {
    this.slash.dispose();
    this.projects.dispose();
    this.header.teardown(false);
    // A live turn keeps running (and persisting) after the pane closes — only
    // detach this view from its event stream (ChatTurnService).
    this.detachTurnRendering();
    this.transcript.clearThinkingStatus();
    this.transcript.stopFollowing();
    if (this.contextStatusInterval !== null) {
      window.clearInterval(this.contextStatusInterval);
      this.contextStatusInterval = null;
    }
    this.unpinKeyboard?.();
    this.unpinKeyboard = null;
    this.releaseHostInsets?.();
    this.releaseHostInsets = null;
    this.composer.destroy();
  }

  refreshModelLabel(): void { this.header.refreshModelLabel(); this.refreshTabTitle(); }

  // ---------- public entry point (used by commands) ----------

  async submitPrompt(text: string, display?: string, maxTokens?: number, opts?: { model?: string; context?: Partial<ContextToggles> }): Promise<boolean> {
    if (!text.trim()) return false;
    if (this.streaming || this.submission.pending) { new Notice("Another request is in progress. Try again when it finishes."); return false; }
    return this.submitDraft((submission) => this.run(text.trim(), display, maxTokens, { ...opts, submission }), false);
  }
  private submitDraft(send: (submission: DraftStart) => Promise<boolean>, consumeDraft = true): Promise<boolean> {
    const generation = this.drafts.generation;
    return this.submission.run(this.inputEl, () => this.drafts.generation === generation, () => this.composer.autosizeInput(), send, consumeDraft);
  }

  // ---------- "@" context picker ----------

  private atItems(): AtItem[] { return this.composer.atItems(); }

  private hashItems(): AtItem[] { return this.composer.hashItems(); }

  /** Apply a project chosen from the "@" menu or the "Chat: choose project" command. */
  applyChosenProject(project: ChatProject): Promise<void> { return this.projects.applyChosen(project); }

  private onAtChoose(item: AtItem): void { this.composer.onAtChoose(item); }

  private renderContextManager(): void { return this.composer.renderContextManager(); }

  private toggleAutomaticContext(key: AutomaticContextKey, enabled: boolean): void { return this.composer.toggleAutomaticContext(key, enabled); }

  private removeContextSource(id: string): void { return this.composer.removeContextSource(id); }

  private retryContextSource(id: string): void { return this.composer.retryContextSource(id); }

  private openContextPicker(): void { return this.composer.openContextPicker(); }

  private renderControls(): void { return this.composer.renderControls(); }

  private renderEmptyState(): void { return this.transcript.renderEmptyState(); }

  /** True when chatting requires configuration the user hasn't done yet. */
  private setupRequired(): boolean {
    return needsCredentialSetup(credentialSetupInputs(this.plugin.router()));
  }


  /** Attach canonical workspace context and hand control back to the user. */
  attachNote(path: string): void {
    const active = this.resolveMarkdownContextView()?.file ?? this.app.workspace.getActiveFile();
    const alreadyIncludedAsActiveNote = this.contextToggles.activeNote && active?.path === path;
    if (!alreadyIncludedAsActiveNote && !this.attachedPaths.some(({ path: attached, kind }) => attached === path && kind === "note")) {
      this.attachedPaths.push({ path, kind: "note" });
    }
    this.renderContextManager();
  }

  prepareWorkspaceQuestion(workspace: Pick<CompanionWorkspaceCard, "kind" | "title" | "contextPath">): void {
    const text = workspace.kind === "research"
      ? `Help me continue ${workspace.title.replace(/^Continue /, "")}. `
      : `Help me continue working with ${workspace.title.replace(/^Continue with /, "")}. `;
    reuseDraft(this.app, this.composer, this.drafts, text, () => { this.attachNote(workspace.contextPath); this.updateUsageBar(); });
  }

  enableVaultSearchForChat(): void { this.toggleAutomaticContext("searchVault", true); }

  clearChat(): void {
    this.detachTurnRendering();
    this.drafts.switchTo(this.conversationId, null);
    this.conversationId = null;
    this.chat.clear();
    this.projects.clear();
    this.composer.resetContextToggles();
    this.composer.dismissedPageUrl = null;
    this.composer.pageOfferEl?.addClass("is-hidden");
    this.renderContextManager();
    this.messagesEl.empty();
    this.renderEmptyState();
    this.setSending(false);
    this.updateUsageBar();
    this.refreshTabTitle();
  }

  private openSettings(): void {
    const app = this.app as ObsidianAppWithSettings;
    if (app.setting?.open) {
      app.setting.open();
      app.setting.openTabById?.("claude-companion");
      return;
    }
    // Some mobile shells do not expose the desktop `app.setting` controller.
    // The built-in command still opens Settings instead of making the tap a no-op.
    app.commands?.executeCommandById?.("app:open-settings");
  }

  // ---------- send / stream ----------

  private async onSend(): Promise<void> {
    if (this.streaming) {
      await this.stopCurrentTurn();
      return;
    }
    if (this.submission.pending) return;
    const text = this.inputEl.value.trim();
    if (!text) return;
    // Check credentials BEFORE clearing the composer — a new user's first
    // message must never be silently discarded.
    const router = this.plugin.router();
    const selectedCli = cliEntries(router).find(entry => entry.backend.id === router.chatBackend);
    if (this.setupRequired() && !selectedCli?.provider.available()) {
      this.transcript.showSetupCard();
      return;
    }
    // A typed obsidian-agent skill invocation ("/wikilink-weaver <note path>") composes into a full turn with vault search on.
    const skill = parseSkillInvocation(text, SKILLS);
    if (skill) {
      const prompt = composeSkillPrompt(skill.entry, skill.args);
      const display = skillDisplay(skill.entry, skill.args);
      this.lastUserText = prompt;
      this.lastDisplay = display;
      await this.submitDraft((submission) => this.run(prompt, display, undefined, { context: { searchVault: true }, submission }));
      return;
    }
    this.lastUserText = text;
    this.lastDisplay = undefined;
    await this.submitDraft((submission) => this.run(text, undefined, undefined, { submission }));
  }

  private setSending(sending: boolean): void {
    this.streaming = sending;
    this.composer.syncPageOffer();
    this.sendBtn.toggleClass("is-stop", sending);
    this.sendBtn.setAttr("aria-label", sending ? "Stop generating" : "Send message");
    if (Platform.isMobile) {
      this.sendBtn.empty();
      setIcon(this.sendBtn, sending ? "square" : "arrow-up");
    } else {
      this.sendBtn.setText(sending ? "Stop" : "Send");
    }
  }

  private run(userText: string, display?: string, maxTokens?: number, opts?: TurnRunOptions): Promise<boolean> {
    return this.execution.run(userText, display, maxTokens, opts);
  }

  /** Push the chatFontSize setting onto the view as --cc-chat-font (drives .cc-body). */
  private applyChatFontSize(): void {
    this.containerEl.style.setProperty("--cc-chat-font", `${this.plugin.settings.chatFontSize}px`);
  }

  private async stopCurrentTurn(): Promise<void> {
    const turn = this.currentTurn;
    if (!turn) {
      this.abort?.abort();
      return;
    }
    await this.plugin.conversations().stopTurn(turn.conversationId, turn.turnId);
  }

  async resumeInterruptedTurn(conversation: Conversation): Promise<void> {
    const receipt = conversation.activeTurn;
    if (receipt?.regenerating) {
      this.loadConversation(conversation);
      await this.regenerate();
      return;
    }
    const original = receipt ? conversation.messages[receipt.userMessageIndex] : undefined;
    const continuation = receipt ? continuationFor(receipt, original?.content) : null;
    if (!receipt || !continuation) return;
    if (original?.role !== "user") { new Notice("Original request unavailable. Start a new question instead."); return; }
    if (this.conversationId !== conversation.id) this.loadConversation(conversation);
    const router = this.plugin.router();
    const cliBackend = router.chatCapabilities().cliBackend;
    if (cliBackend && cliBackend === receipt.backend) {
      const owner = receipt.cliSessionId ? receipt : conversation;
      const scope = cliBackend === "acp-cli" ? router.acpCli.backend.protocol?.sessionScope : undefined;
      if (owner.cliSessionScope === scope && (cliBackend !== "acp-cli" || scope)) {
        this.resumeCliSessionId = owner.cliSessionId ?? null;
        this.resumeAcpScope = scope ?? null;
      }
    }
    this.continuationDepth = continuation.depth;
    try {
      await this.run(continuation.prompt, continuation.display, undefined, { media: readTurnMedia([original]), sources: readTurnContext([original]) });
    } catch (error) { new Notice(`Request not sent. ${errorMessage(error)}`); }
    finally {
      this.resumeCliSessionId = null;
      this.resumeAcpScope = null;
      this.continuationDepth = 0;
    }
  }

  private currentResumeCliSessionId(): string | null {
    if (this.resumeAcpScope) {
      const router = this.plugin.router();
      if (router.chatCapabilities().cliBackend !== "acp-cli" || router.acpCli.backend.protocol?.sessionScope !== this.resumeAcpScope) return null;
    }
    return this.resumeCliSessionId;
  }

  // ---------- rendering ----------

  /** Re-attach the failed turn's media so a retry (or edit) still has it. */
  private restoreMediaAfterFailure(): void {
    if (this.attachedMedia.length || this.composer.pastedImages.pending) return;
    try { this.attachedMedia = readTurnMedia(this.messages); this.renderContextManager(); }
    catch { /* Retry reports unavailable original attachments without changing the draft. */ }
  }

  refreshBackendPill(): Promise<void> { return this.header.refreshBackendPill(); }

  refreshContextStatus(): Promise<void> { return this.header.refreshContextStatus(); }

  private resolveMarkdownContextView(): MarkdownView | null {
    const active = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (active?.file) {
      this.lastMarkdownView = active;
      this.lastMarkdownFilePath = active.file.path;
      return active;
    }

    const activeFile = this.app.workspace.getActiveFile();
    const leaves = this.app.workspace.getLeavesOfType("markdown");
    const views = leaves.map((leaf) => leaf.view).filter((view): view is MarkdownView => view instanceof MarkdownView && !!view.file);
    const byActiveFile = activeFile ? views.find((view) => view.file?.path === activeFile.path) : null;
    const byLastFile = this.lastMarkdownFilePath ? views.find((view) => view.file?.path === this.lastMarkdownFilePath) : null;
    const fallback = byActiveFile ?? byLastFile ?? this.lastMarkdownView;
    if (fallback?.file) {
      this.lastMarkdownView = fallback;
      this.lastMarkdownFilePath = fallback.file.path;
      return fallback;
    }
    return null;
  }

  private openMcpMenu(anchor: MouseEvent | HTMLElement): void { return this.header.openMcpMenu(anchor); }
  private openOverflowMenu(): void { return this.header.openOverflowMenu(); }
  private openModelMenu(): void { return this.header.openModelMenu(); }

  /** Re-run the previous user turn; the saved answer survives until replacement succeeds. */
  private async regenerate(opts?: { maxTokens?: number }): Promise<void> {
    const user = [...this.messages].reverse().find((message) => message.role === "user");
    if (this.streaming || !user) return;
    try {
      const media = readTurnMedia(this.messages);
      await this.run(user.content, user.display, opts?.maxTokens, { regenerate: true, media, sources: readTurnContext(this.messages) });
    } catch (error) { new Notice(`Request not sent. ${errorMessage(error)}`); }
  }
}
