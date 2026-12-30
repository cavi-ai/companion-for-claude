import { type App, type EventRef, type MarkdownView, setIcon, type TFile } from "obsidian";
import { CompanionNotice as Notice } from "../../notice";
import { ProvenanceFooters } from "./provenanceFooter";
import { renderCanvasResult } from "./canvasResult";
import type { TranscriptHost } from "./hosts";
import type { ChatMessage, ToolTraceEntry } from "../../types";
import { errorMessage } from "../../records";
import type { AgentTurnResult } from "../../agent/loop";
import type { ChatTurnService, TurnEvent } from "../../chat/turnService";
import type { ToolResultBlock, ToolUseBlock } from "../../providers/types";
import type { Conversation } from "../../conversations/store";
import { hasIncompleteHtmlArtifactFence } from "../streamRender";
import { TurnRenderer, type TurnRendererHost } from "../turnRenderer";
import { ARTIFACT_HEIGHT } from "../../artifacts/renderInline";
import { extractArtifact, saveArtifactNote, saveChatNote, savePlanNote } from "../../artifacts/artifactStore";
import { contextSnapshot } from "../../artifacts/replyContext";
import { exportCitationLinks, type CitationTarget } from "../../chat/provenance";
import { extractTasks, isPlanReply } from "../../build/spec";
import { errorHint, type ErrorHintProvider } from "../../providers/errorHints";
import { chipLabel, previewText } from "../toolChipLabel";
import { addUsage, foldUsage } from "../../usage/tokens";
import type { CompanionWorkspaceCard } from "../companionWorkspace";
import { quickNotice } from "../../notice";
import { removeInterruptedTurnRow, renderInterruptedTurnRow, renderRecoverableEditRow } from "./recoveryRows";
import { renderResearchQuickActions } from "./researchQuickActions";
import { ThinkingStatus } from "./thinkingStatus";
import { StickToBottom } from "./stickToBottom";
import { insertReplyIntoNote } from "./replyInsertion";
import type { ChatSession, TurnState } from "./chatSession";
import { refusalNotice } from "../../providers/refusal";

export interface TranscriptDeps {
  /** Prepare text after any replacement confirmation, optionally sending it. */
  setDraft(text: string, send?: boolean): void;
  reuseDraft(text: string, display?: string): void;
  prepareWorkspaceQuestion(workspace: Pick<CompanionWorkspaceCard, "kind" | "title" | "contextPath">): void;
  regenerate(opts?: { maxTokens?: number }): Promise<void>;
  renderMarkdownInto(el: HTMLElement, markdown: string): Promise<void>;
  renderSetupCard(parent: HTMLElement): void;
  renderStreamingArtifactInto(el: HTMLElement, buffer: string): void;
  resolveMarkdownContextView(): MarkdownView | null;
  resumeInterruptedTurn(conversation: Conversation): Promise<void>;
  reviewLastProposedEdit(conversation: Conversation): Promise<void>;
  discardLastProposedEdit(conversation: Conversation): Promise<void>;
  restoreMediaAfterFailure(): void;
  setSending(sending: boolean): void;
  setupRequired(): boolean;
  submitPrompt(text: string, display?: string): Promise<void>;
  updateUsageBar(): void;
}

/** The message list: stored/live bubbles, turn rendering, tool chips, reply actions, empty-state and setup-card hosting. */
export class Transcript {
  private list!: HTMLElement;
  private stick: StickToBottom | null = null;
  private workspaceGeneration = 0;
  private readonly provenance: ProvenanceFooters;
  /** The transcript's scroller; it follows the latest message while the reader is at the bottom. */
  get messagesEl(): HTMLElement { return this.list; }
  set messagesEl(el: HTMLElement) {
    this.provenance.clear();
    this.stick?.destroy();
    this.list = el;
    this.stick = new StickToBottom(el, { ResizeObserver: window.ResizeObserver, MutationObserver: window.MutationObserver });
  }
  /** Rotating "thinking" status word timer + per-turn start offset. */
  private readonly thinking = new ThinkingStatus();
  constructor(private app: App, private plugin: TranscriptHost, private chat: ChatSession, private deps: TranscriptDeps) { this.provenance = new ProvenanceFooters(app, () => this.messagesEl); }

  private get turn(): TurnState { return this.chat.turn; }
  private get lastUserText(): string { return this.chat.lastUserText; }
  private get messages(): ChatMessage[] { return this.chat.messages; }

  /** Render one persisted message, including assistant action buttons. */
  renderStoredMessage(m: ChatMessage): void {
    this.renderMessage(m.role, m.display ?? m.content, {
      command: m.role === "user" && m.display !== undefined,
      prompt: m.content,
      stored: m,
    });
  }

  renderEmptyState(): void {
    if (this.messages.length > 0) return;
    this.messagesEl.empty();
    const empty = this.messagesEl.createDiv({ cls: "cc-empty" });
    setIcon(empty.createDiv({ cls: "cc-empty-icon" }), "sparkles");
    empty.createDiv({ cls: "cc-empty-title", text: "Claude, in your vault." });
    empty.createDiv({
      cls: "cc-empty-sub",
      text: "Stay in the thread across notes, research, thinking, and finished work.",
    });
    if (this.deps.setupRequired()) {
      // Without a credential every example below would just error — show the
      // connect card instead and stop.
      this.deps.renderSetupCard(empty);
      return;
    }
    const workspaceMount = empty.createDiv({ cls: "cc-context-workspace-mount", attr: { "aria-live": "polite" } });
    void this.renderContextualWorkspace(workspaceMount);
    empty.createDiv({ cls: "cc-empty-section-label", text: "START SOMETHING ELSE" });
    const examples: { label: string; prompt: string; needsActiveNote?: boolean }[] = [
      { label: "📋 Summarize my active note", prompt: "Summarize my active note as concise bullet points with the key takeaways first.", needsActiveNote: true },
      { label: "📊 Turn this into a dashboard", prompt: "Turn my current note into a single beautiful, self-contained interactive dashboard artifact using the design system.", needsActiveNote: true },
      { label: "🗺️ Plan a feature", prompt: "Help me plan a feature. Ask me clarifying questions first, then produce an implementation plan." },
      { label: "🔍 Ask across my vault", prompt: "Search my vault and answer: what have I written about " },
      { label: "🔬 Research a question", prompt: "Help me start a research project. Ask what question I'm investigating, then create the project, and suggest the first sources to capture." },
    ];
    const grid = empty.createDiv({ cls: "cc-empty-examples" });
    for (const ex of examples) {
      const card = grid.createEl("button", { cls: "cc-example", text: ex.label });
      card.addEventListener("click", () => {
        if (ex.needsActiveNote && !this.app.workspace.getActiveFile()) {
          new Notice("Open a note first, then try this one.");
          return;
        }
        // A trailing-space prompt (the vault-search one) waits for the user to type.
        this.deps.setDraft(ex.prompt, !ex.prompt.endsWith(" "));
      });
    }
  }

  watchWorkspace(register: (ref: EventRef) => void): void {
    const refresh = () => {
      const mount = this.messagesEl.querySelector<HTMLElement>(".cc-context-workspace-mount");
      if (mount && this.messages.length === 0) void this.renderContextualWorkspace(mount);
    };
    register(this.app.workspace.on("file-open", refresh));
    register(this.app.workspace.on("active-leaf-change", refresh));
    this.provenance.watch(register);
  }

  private async renderContextualWorkspace(mount: HTMLElement): Promise<void> {
    const generation = ++this.workspaceGeneration;
    mount.empty();
    const workspace = await this.plugin.views().companionWorkspaceContext();
    if (generation !== this.workspaceGeneration || !mount.isConnected || this.messages.length > 0 || !workspace) return;
    const card = mount.createEl("section", { cls: `cc-context-workspace is-${workspace.kind}`, attr: { "aria-label": "Current Companion workspace" } });
    card.createDiv({ cls: "cc-context-workspace-eyebrow", text: workspace.eyebrow });
    card.createEl("h3", { text: workspace.title });
    card.createEl("p", { text: workspace.description });
    card.createDiv({ cls: "cc-context-workspace-meta", text: workspace.meta });
    const actions = card.createDiv({ cls: "cc-context-workspace-actions" });
    const primary = actions.createEl("button", { cls: "mod-cta", text: workspace.primaryAction });
    const secondary = actions.createEl("button", { text: workspace.secondaryAction });
    if (workspace.kind === "research") {
      primary.addEventListener("click", () => void this.plugin.research().activateResearchDesk(workspace.contextPath));
      secondary.addEventListener("click", () => void this.deps.prepareWorkspaceQuestion(workspace));
      // The project's actual next steps as one-click chat turns.
      if (workspace.quickActions?.length) {
        renderResearchQuickActions(mount, workspace.quickActions, (prompt) => {
          this.deps.setDraft(prompt, true);
        });
      }
    } else {
      primary.addEventListener("click", () => void this.deps.prepareWorkspaceQuestion(workspace));
      secondary.addEventListener("click", () => void this.plugin.views().activateRelatedView());
    }
  }

  /** Surface the setup card on a blocked send without losing the typed text. */
  showSetupCard(): void {
    const existing = this.messagesEl.querySelector<HTMLElement>(".cc-setup-card");
    if (existing) {
      existing.addClass("cc-setup-attn");
      window.setTimeout(() => existing.removeClass("cc-setup-attn"), 900);
      return;
    }
    this.deps.renderSetupCard(this.messagesEl);
    this.jumpToBottom();
  }

  /** Adapt this view to the TurnRenderer host contract (one per turn). */
  private turnHost(): TurnRendererHost {
    return {
      renderMarkdownInto: (el, md) => this.deps.renderMarkdownInto(el, md),
      renderStreamingArtifactInto: (el, buffer) => this.deps.renderStreamingArtifactInto(el, buffer),
      scrollToBottom: () => this.scrollToBottom(),
      clearThinkingStatus: () => this.clearThinkingStatus(),
      createThinkingPanel: (bubble) => this.createThinkingPanel(bubble),
      annotateTruncated: (bubble) => this.annotateTruncated(bubble),
      mergeTurnUsage: (usage) => {
        this.turn.turnUsage = foldUsage(this.turn.turnUsage, usage);
      },
      syncBuffer: (buffer) => {
        this.turn.lastBuffer = buffer;
      },
    };
  }

  /**
   * Subscribe this view's bubble/body to a conversation's live turn: the
   * replay buffer renders first, then live events, through the same
   * TurnRenderer/tool-chips pipeline a same-view run() used to drive directly.
   * Returns the unsubscribe — self-invoked once the turn settles.
   */
  startTurnRendering(conversationId: string, bubble: HTMLElement, body: HTMLElement, wantThinking: boolean, turnService: ChatTurnService): () => void {
    const turnId = turnService.live(conversationId)?.turnId;
    const conversation = this.plugin.conversations().list().find((entry) => entry.id === conversationId);
    const previous = conversation?.activeTurn?.regenerating ? conversation : undefined;
    if (previous) bubble.addClass("cc-regeneration");
    const previousBubble = previous ? bubble.previousElementSibling : null;
    const renderer = new TurnRenderer(this.turnHost(), bubble, body, wantThinking);
    const chips = this.createToolChips(bubble, body);
    const status = bubble.querySelector<HTMLElement>(".cc-turn-status");
    let unsubscribe: () => void = () => undefined;
    const settle = (result: AgentTurnResult): void => {
      status?.remove();
      void this.settleTurnRendering(conversationId, bubble, body, renderer, result, previous, previousBubble).finally(() => {
        unsubscribe();
        if (this.turn.turnRenderUnsubscribe === unsubscribe) {
          this.turn.turnRenderUnsubscribe = null;
          const saved = this.plugin.conversations().list().find(entry => entry.id === conversationId);
          if (turnId && saved?.activeTurn?.id === turnId && saved.activeTurn.state !== "running") this.renderInterruptedTurn(saved);
        }
      });
    };
    const apply = (event: TurnEvent): void => {
      switch (event.kind) {
        case "text": renderer.onText(event.delta); break;
        case "thinking": renderer.onThinking(event.delta); break;
        case "progress": chips.note(event.text); break;
        case "toolStart": status?.setText("Using a tool…"); chips.start(event.block); break;
        case "toolResult": status?.setText("Working…"); chips.finish(event.block, event.result); renderer.markToolBoundary(); break;
        case "notice": this.annotateAgentNotice(bubble, event.text); break;
        case "usage": renderer.onUsage(event.usage); break;
        case "truncated": renderer.onTruncated(); break;
        case "done": settle(event.result); break;
        case "error": settle({ text: renderer.buffer, trace: [], error: event.error }); break;
      }
    };
    unsubscribe = turnService.subscribe(conversationId, (message) => {
      if (message.kind === "replay") { for (const e of message.events) apply(e); return; }
      apply(message);
    });
    return unsubscribe;
  }

  /** The DOM-only half of finishing a turn: final render, persisted-message push (view-local), error box. Persistence itself runs through ChatTurnService's completeTurn/interruptTurn regardless of whether this fires. */
  private async settleTurnRendering(
    conversationId: string,
    bubble: HTMLElement,
    body: HTMLElement,
    renderer: TurnRenderer,
    result: AgentTurnResult,
    previous?: Conversation,
    previousBubble?: Element | null,
  ): Promise<void> {
    // Idempotent per bubble: "done"/"error" and a stale replay can both reach
    // here for the same turn — only the first call commits the message + actions.
    if (bubble.dataset.ccFinished === "1") return;
    bubble.dataset.ccFinished = "1";
    const messages = this.messages;
    const contextSources = this.plugin.conversations().list().find((c) => c.id === conversationId)?.activeTurn?.contextSources ?? messages.at(-1)?.contextSources;
    this.clearThinkingStatus();

    // Never persist a half-generated HTML artifact fence left by an abort.
    const incompleteArtifact = !!result.aborted && hasIncompleteHtmlArtifactFence(result.text);
    if (incompleteArtifact) {
      this.renderInterruptedArtifact(body);
    } else {
      try {
        await renderer.finalize(result.text);
      } catch {
        body.setText(result.text);
      }
    }
    if (this.messages !== messages) return; // A late render must not change another conversation.
    // A declined replacement never takes the place of an answer.
    const keepPrevious = !!previous && (!!result.error || !!result.aborted || (result.refusal ? !previous.messages.at(-1)?.refusal : !result.text.trim()));
    if (previous) {
      if (keepPrevious) {
        this.chat.messages = [...previous.messages];
        this.annotateContext(previous.messages.at(-2)?.contextSources ?? []);
        this.annotateAgentNotice(bubble, "Previous answer kept.");
      } else {
        previousBubble?.remove();
        if (this.messages.at(-1)?.role === "assistant") this.messages.pop();
        this.annotateContext(previous.activeTurn?.contextSources ?? []);
      }
    }
    const full = !keepPrevious && !incompleteArtifact && result.text.trim().length > 0 ? result.text : null;
    const refusal = keepPrevious ? undefined : result.refusal;
    if (full || refusal) this.messages.push({ role: "assistant", content: full ?? "", ...(result.trace.length > 0 ? { toolTrace: result.trace } : {}), ...(refusal ? { refusal } : {}) });
    if (full) {
      this.addAssistantActions(bubble, full, contextSources, this.plugin.conversations().list().find(c => c.id === conversationId)?.messages.at(-1));
    }
    if (result.error && !full) {
      const providerId = (result.error as Error & { ccProvider?: ErrorHintProvider }).ccProvider ?? "anthropic";
      this.renderError(body, result.error.message || "Request failed", providerId);
      this.deps.restoreMediaAfterFailure();
    }
    if (this.turn.currentTurn?.conversationId === conversationId) {
      this.turn.unregisterCurrentTurn = null;
      this.turn.currentTurn = null;
      this.deps.setSending(false);
      this.turn.abort = null;
    }
    this.turn.session = this.turn.turnUsage.reduce(addUsage, this.turn.session);
    this.turn.turnUsage = [];
    this.deps.updateUsageBar();
    this.scrollToBottom();
  }

  /** Live tool chips for the in-flight agent turn, inserted above the answer body. */
  private createToolChips(bubble: HTMLElement, body: HTMLElement) {
    let container: HTMLElement | null = null;
    const open = new Map<string, HTMLElement>();
    const ensure = (): HTMLElement => {
      if (!container) {
        container = bubble.createDiv({ cls: "cc-tool-chips" });
        bubble.insertBefore(container, body);
      }
      return container;
    };
    return {
      /** A progress note, above the chips of the tool calls it introduces. */
      note: (text: string): void => {
        ensure().createDiv({ cls: "cc-progress-note", text });
        this.scrollToBottom();
      },
      start: (block: ToolUseBlock): void => {
        const chip = ensure().createEl("details", { cls: "cc-tool-chip is-running" });
        chip.createEl("summary", { cls: "cc-tool-chip-summary", text: chipLabel(block.name, block.input) });
        open.set(block.id, chip);
        this.scrollToBottom();
      },
      finish: (block: ToolUseBlock, result: ToolResultBlock): void => {
        const chip = open.get(block.id);
        if (!chip) return;
        chip.removeClass("is-running");
        if (result.is_error) chip.addClass("is-error");
        chip.createEl("pre", { cls: "cc-tool-chip-result", text: previewText(result.content) });
        renderCanvasResult(this.app, bubble, block.name, previewText(result.content), !result.is_error);
      },
    };
  }

  /** Re-render persisted tool chips (from a message's toolTrace) on replay. */
  private renderTraceChips(bubble: HTMLElement, body: HTMLElement, trace: ToolTraceEntry[]): void {
    const container = bubble.createDiv({ cls: "cc-tool-chips" });
    bubble.insertBefore(container, body);
    for (const t of trace) {
      const chip = container.createEl("details", { cls: `cc-tool-chip${t.ok ? "" : " is-error"}` });
      chip.createEl("summary", { cls: "cc-tool-chip-summary", text: chipLabel(t.name, t.argsSummary) });
      chip.createEl("pre", { cls: "cc-tool-chip-result", text: t.resultPreview });
      renderCanvasResult(this.app, bubble, t.name, t.resultPreview, t.ok);
    }
  }

  /** Muted status line under an agent turn (iteration cap, early end). */
  private annotateAgentNotice(bubble: HTMLElement, text: string): void {
    bubble.createDiv({ cls: "cc-agent-notice", text });
  }

  renderInterruptedTurn(conversation: Conversation): void {
    renderInterruptedTurnRow(this.messagesEl, conversation, (c) => void this.deps.resumeInterruptedTurn(c));
  }

  /** A new send supersedes the interrupted/capped row; the receipt still drives reload rendering. */
  clearInterruptedTurnRow(): void {
    if (this.messagesEl) removeInterruptedTurnRow(this.messagesEl);
  }

  renderRecoverableEdit(conversation: Conversation): void {
    renderRecoverableEditRow(this.messagesEl, conversation, (c) => void this.deps.reviewLastProposedEdit(c), (c) => void this.deps.discardLastProposedEdit(c));
  }

  /** The round spark mark before an assistant bubble's content (screen-reader label "Claude" is carried by .cc-role, not this icon). */
  private addSparkMark(bubble: HTMLElement): void {
    setIcon(bubble.createSpan({ cls: "cc-spark" }), "sparkles");
  }

  createAssistantBubble(): { bubble: HTMLElement; body: HTMLElement } {
    // These controls retry the latest question, so they must not remain on earlier turns.
    for (const selector of [".cc-regenerate", ".cc-error-retry"]) this.messagesEl.querySelectorAll(selector).forEach(button => button.remove());
    const bubble = this.messagesEl.createDiv({ cls: "cc-msg cc-assistant" });
    bubble.createDiv({ cls: "cc-role", text: "Claude" });
    this.addSparkMark(bubble);
    bubble.createSpan({ cls: "cc-turn-status", text: "Working…", attr: { role: "status", "aria-live": "polite" } });
    const body = bubble.createDiv({ cls: "cc-body" });
    // One indicator only: the breathing smiley in the thinking status. (The old
    // "▍" cursor was a second clay marker fighting it.)
    this.thinking.start(body);
    this.scrollToBottom();
    return { bubble, body };
  }

  clearThinkingStatus(): void {
    this.thinking.clear();
  }

  /**
   * Insert a collapsible reasoning panel before the answer body. Returns the
   * element that thinking text is streamed into. Inserted once per turn.
   */
  private createThinkingPanel(bubble: HTMLElement): HTMLElement {
    const details = bubble.createEl("details", { cls: "cc-thinking" });
    details.setAttr("open", "");
    details.createEl("summary", { cls: "cc-thinking-summary", text: "Reasoning" });
    const pre = details.createEl("pre", { cls: "cc-thinking-body" });
    // Place the panel right after the role label, above the answer body.
    const body = bubble.querySelector(".cc-body");
    if (body) bubble.insertBefore(details, body);
    return pre;
  }

  renderMessage(role: "user" | "assistant", text: string, opts?: { command?: boolean; prompt?: string; stored?: ChatMessage }): void {
    const stored = opts?.stored;
    if (!stored && this.messages.length === 1) this.messagesEl.empty();
    const bubble = this.messagesEl.createDiv({ cls: `cc-msg cc-${role}${opts?.command ? " cc-command" : ""}` });
    if (opts?.command) {
      this.renderCommandChip(bubble, text);
    } else {
      bubble.createDiv({ cls: "cc-role", text: role === "user" ? "You" : "Claude" });
      if (role === "assistant") this.addSparkMark(bubble);
      const body = bubble.createDiv({ cls: "cc-body" });
      if (role === "assistant" && stored?.toolTrace?.length) this.renderTraceChips(bubble, body, stored.toolTrace);
      const rendering = this.deps.renderMarkdownInto(body, text);
      if (stored) void rendering.catch(() => body.setText(text));
      if (stored?.refusal) this.annotateAgentNotice(bubble, refusalNotice(stored.refusal, text.trim().length > 0));
    }
    if (role === "user") {
      this.addUserActions(bubble, opts?.prompt ?? text, opts?.command ? text : undefined);
      if (stored) this.renderContextNote(bubble, stored.contextSources);
    } else if (stored?.content.trim()) {
      const user = this.messages[this.messages.indexOf(stored) - 1];
      this.addAssistantActions(bubble, stored.content, user?.role === "user" ? user.contextSources : undefined, stored, stored === this.messages.at(-1));
    }
    // A send shows the latest message; saved history does not change scroll ownership.
    if (!stored) {
      if (role === "user") this.jumpToBottom();
      else this.scrollToBottom();
    }
  }

  /** A slash command / workflow invocation renders as a compact accent chip
   *  (e.g. "/summarize") instead of a plain user bubble of raw prompt text. */
  private renderCommandChip(bubble: HTMLElement, label: string): void {
    const chip = bubble.createDiv({ cls: "cc-command-chip" });
    setIcon(chip.createSpan({ cls: "cc-command-chip-icon" }), "terminal");
    chip.createSpan({ cls: "cc-command-chip-label", text: label });
  }

  private renderError(body: HTMLElement, message: string, provider: ErrorHintProvider): void {
    // Append below any partial streamed content — never destroy what arrived.
    // But a failure before the first token leaves the "thinking" indicator in
    // place; drop it so the bubble doesn't show both a spinner and the error.
    body.querySelector(".cc-thinking-status")?.remove();
    const box = body.createDiv({ cls: "cc-error" });
    box.createSpan({ cls: "cc-error-title", text: "Couldn’t reach the model" });
    box.createSpan({ text: message });
    const hint = errorHint(message, provider);
    if (hint) box.createDiv({ cls: "cc-error-hint", text: hint });
    if (this.lastUserText) {
      const retry = box.createEl("button", { cls: "cc-error-retry", text: "Retry" });
      retry.addEventListener("click", () => void this.deps.regenerate());
    }
  }

  /** Flag a reply that the model truncated at the output-token limit. */
  private annotateTruncated(bubble: HTMLElement): void {
    if (bubble.querySelector(".cc-truncated-note")) return;
    const cap = this.chat.controls?.maxTokens ?? this.plugin.settings.maxTokens;
    const note = bubble.createDiv({ cls: "cc-truncated-note" });
    note.createSpan({ cls: "cc-truncated-title", text: "Response hit the output-token limit" });
    note.createSpan({ text: ` — it was cut off at ${cap} tokens.` });
    const retry = note.createEl("button", { cls: "cc-error-retry", text: "Retry with a higher limit" });
    retry.addEventListener("click", () => void this.deps.regenerate({ maxTokens: Math.min(cap * 2, 64000) }));
  }

  private renderInterruptedArtifact(body: HTMLElement): void {
    body.empty();
    const box = body.createDiv({ cls: "cc-error" });
    box.createSpan({ cls: "cc-error-title", text: "Artifact generation stopped" });
    box.createSpan({ text: "The HTML block did not finish, so it was not saved to the chat history." });
  }

  annotateContext(sources: string[]): void {
    const users = this.messagesEl.querySelectorAll<HTMLElement>(".cc-user");
    const last = users[users.length - 1];
    if (!last) return;
    last.querySelectorAll(".cc-context-note").forEach((label) => label.remove());
    this.renderContextNote(last, sources);
  }

  private renderContextNote(bubble: HTMLElement, sources?: string[]): void {
    const valid = Array.isArray(sources) && sources.every((source) => typeof source === "string");
    if (valid && sources.length === 0) return;
    bubble.createDiv({ cls: "cc-context-note", text: valid ? `+ context: ${sources.join(", ")}` : "Context details unavailable" });
  }

  private addAssistantActions(bubble: HTMLElement, full: string, contextSources?: string[], message?: ChatMessage, latest = true): void {
    const sources = contextSnapshot(contextSources);
    bubble.querySelectorAll(":scope > .cc-actions, :scope > .cc-provenance").forEach((el) => el.remove());
    // Per-code-block copy buttons inside the rendered markdown.
    this.decorateCodeBlocks(bubble);
    this.provenance.render(bubble, full, message?.content === full ? message.citationTargets : undefined);
    const output = () => exportCitationLinks(full, this.provenance.targets(bubble));
    const bar = bubble.createDiv({ cls: "cc-actions" });
    this.actionBtn(bar, "Copy", "copy", () => {
      void navigator.clipboard.writeText(output());
      quickNotice("Copied to clipboard");
    });
    this.actionBtn(bar, "Insert", "text-cursor-input", () => void insertReplyIntoNote(this.deps.resolveMarkdownContextView(), output()));
    // One Save button that adapts to the content: an artifact saves as an inline
    // `claude-html` note (accented to stand out), anything else saves as a plain
    // chat note. (These used to be two separate buttons running the same handler.)
    const isArtifact = !!extractArtifact(full);
    const saveBtn = this.actionBtn(
      bar,
      isArtifact ? "Save artifact" : "Save as note",
      isArtifact ? "layout-dashboard" : "save",
      () => {
        if (saveBtn.disabled) return;
        saveBtn.disabled = true;
        void this.saveReplyAsNote(output(), sources, this.provenance.targets(bubble))
          .catch((error: unknown) => new Notice(`Couldn't save or open the reply: ${errorMessage(error)}`))
          .finally(() => { saveBtn.disabled = false; });
      },
    );
    if (isArtifact) saveBtn.addClass("cc-accent");
    // A plan reply (has a `## Build tasks` checklist) gets execution buttons:
    // "Implement" runs the tasks in-app via agent mode (vault work); "Build"
    // hands the plan off to Claude Code (code work outside the vault).
    if (isPlanReply(full)) {
      const impl = this.actionBtn(bar, "Implement", "play", () => void this.implementFromReply(full));
      impl.addClass("cc-accent");
      this.actionBtn(bar, "Build", "hammer", () => void this.buildFromReply(output(), sources, this.provenance.targets(bubble)));
    }
    // Regenerate the last reply (only on the most recent assistant message).
    const tail = this.messages[this.messages.length - 1];
    const isLast = tail?.role === "assistant";
    if (latest && isLast && this.lastUserText) {
      this.actionBtn(bar, "Regenerate", "refresh-cw", () => void this.deps.regenerate()).addClass("cc-regenerate");
    }
  }

  private addUserActions(bubble: HTMLElement, prompt: string, display?: string): void {
    const bar = bubble.createDiv({ cls: "cc-actions" });
    this.actionBtn(bar, "Copy prompt", "copy", () => void navigator.clipboard.writeText(prompt));
    this.actionBtn(bar, "Use again", "text-cursor-input", () => this.deps.reuseDraft(prompt, display));
  }

  /** Add a hover "copy" button to each <pre><code> block in a rendered reply. */
  private decorateCodeBlocks(bubble: HTMLElement): void {
    bubble.querySelectorAll("pre").forEach((pre) => {
      if (pre.querySelector(".cc-code-copy")) return; // already decorated
      const el = pre as HTMLElement;
      el.addClass("cc-has-copy");
      const btn = el.createEl("button", { cls: "cc-code-copy", text: "Copy", attr: { "aria-label": "Copy code" } });
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const code = pre.querySelector("code")?.textContent ?? pre.textContent ?? "";
        void navigator.clipboard.writeText(code);
        btn.setText("Copied!");
        window.setTimeout(() => btn.setText("Copy"), 1200);
      });
    });
  }

  private actionBtn(bar: HTMLElement, label: string, icon: string, onClick: () => void): HTMLButtonElement {
    const btn = bar.createEl("button", { cls: "cc-action clickable-icon", attr: { "aria-label": label, title: label } });
    setIcon(btn, icon);
    btn.addEventListener("click", onClick);
    return btn;
  }

  /** Keep the latest message in view unless the reader has scrolled up. */
  scrollToBottom(): void {
    this.stick?.follow();
  }

  /** Show the latest message and resume following it. */
  jumpToBottom(): void {
    this.stick?.jump();
  }

  stopFollowing(): void {
    this.provenance.clear();
    this.workspaceGeneration++;
    this.stick?.destroy();
    this.stick = null;
  }

  /**
   * Execute the plan in-app: feed its build tasks back through agent mode so
   * Claude actually does the vault work (create/edit notes, canvases, bases) —
   * each write still confirms. Needs agent mode + Claude; otherwise points the
   * user at the Build (Claude Code) handoff instead.
   */
  private async implementFromReply(full: string): Promise<void> {
    if (this.chat.streaming) return;
    if (!this.plugin.settings.agentModeEnabled || !this.plugin.router().chatCapabilities().agentActions) {
      new Notice("Turn on agent mode (and use Claude or Claude Code) to implement in-app, or use Build to hand off to Claude Code.");
      return;
    }
    if (this.chat.mode.mode !== "act") {
      new Notice("Switch to Act to let me make the changes, then hit Implement again.");
      return;
    }
    const tasks = extractTasks(full);
    const list = tasks.map((t, i) => `${i + 1}. ${t.title}`).join("\n");
    const prompt =
      "Implement the plan above by actually doing the work in my vault. Go through these build tasks in order, " +
      "using your vault tools to create and edit the notes/canvases/bases each one calls for — don't just re-describe the plan. " +
      "Note briefly what you changed after each. If a task requires code changes outside the vault, say so and skip it.\n\n" +
      `Tasks:\n${list}`;
    await this.deps.submitPrompt(prompt, "Implement plan");
  }

  /** Save a plan reply as a `type: plan` note, then hand it to the build flow. */
  private async buildFromReply(full: string, contextSources?: string[], citationTargets?: CitationTarget[]): Promise<void> {
    const file = await this.savePlanReply(full, contextSources, citationTargets);
    await this.plugin.research().handoffToBuild(file);
  }

  private async savePlanReply(full: string, contextSources?: string[], citationTargets?: CitationTarget[]) {
    const artifact = extractArtifact(full);
    const { tags, summary, title } = await this.maybeIndex(full);
    const planTitle = title ?? artifact?.title ?? this.fallbackTitle();
    return savePlanNote(this.app, this.plugin.settings.planFolder, planTitle, full, {
      extraTags: tags,
      ...(citationTargets ? { citationTargets } : {}),
      ...(contextSources ? { contextSources } : {}),
      ...(summary !== undefined ? { summary } : {}),
    });
  }

  /**
   * Index a document for durable storage: tags + a one-line summary, generated
   * by the utility provider (local Ollama when available, else Claude — heavy
   * lifting offloads automatically). Best-effort: never blocks a save.
   */
  private async maybeIndex(content: string): Promise<{ tags: string[]; summary?: string; title?: string }> {
    if (!this.plugin.settings.autoTagOnSave) return { tags: [] };
    try {
      const { summarizeAndTag } = await import("../../indexing/autoTagger");
      const { vaultVocabulary } = await import("../../tags/vaultTags");
      const res = await summarizeAndTag(this.plugin.router(), content, vaultVocabulary(this.app));
      return {
        tags: res.tags,
        ...(res.summary ? { summary: res.summary } : {}),
        ...(res.title ? { title: res.title } : {}),
      };
    } catch (e) {
      console.debug("Claude Companion: auto-tag failed", e);
      return { tags: [] };
    }
  }

  /**
   * A title derived from the *answer*, never the prompt. Used as a fallback when
   * the indexer (which produces a better title) is disabled or fails.
   */
  private fallbackTitle(): string {
    const firstAssistant = this.messages.find((m) => m.role === "assistant")?.content ?? "";
    const line = firstAssistant
      .split("\n")
      .map((l) => l.replace(/^#+\s*/, "").replace(/[*_`]/g, "").trim())
      .find((l) => l.length > 0) ?? "";
    // Match the first sentence with a lookahead (lookbehind is unsupported on iOS < 16.4).
    const sentence = line.match(/^.*?[.?!](?=\s)/)?.[0] || line;
    return (sentence || "Claude chat").slice(0, 60);
  }

  /** Save an indexed chat, plan, or inline artifact with this reply's source context. */
  private async saveReplyAsNote(full: string, contextSources?: string[], citationTargets?: CitationTarget[]): Promise<void> {
    const artifact = extractArtifact(full);
    new Notice("Indexing & saving…");
    let file: TFile;

    // A plan reply carries a `## Build tasks` checklist. Save it as a canonical
    // `type: plan` note (artifact renders inline + checklist drives Build).
    if (isPlanReply(full)) {
      file = await this.savePlanReply(full, contextSources, citationTargets);
    } else if (artifact) {
      const { tags, summary } = await this.maybeIndex(`${artifact.title}\n\n${full}`);
      file = await saveArtifactNote(this.app, this.plugin.settings.artifactFolder, artifact, {
        height: ARTIFACT_HEIGHT,
        ...(citationTargets ? { citationTargets } : {}),
        ...(contextSources ? { contextSources } : {}),
        baseTags: this.plugin.settings.artifactBaseTags,
        extraTags: tags,
        ...(summary !== undefined ? { summary } : {}),
      });
    } else {
      const { tags, summary, title } = await this.maybeIndex(full);
      const heuristic = full.split("\n").find((l) => l.trim())?.replace(/^#+\s*/, "").slice(0, 60) ?? "Claude reply";
      file = await saveChatNote(this.app, this.plugin.settings.chatFolder, title ?? heuristic, full, {
        baseTags: this.plugin.settings.chatBaseTags,
        ...(citationTargets ? { citationTargets } : {}),
        ...(contextSources ? { contextSources } : {}),
        extraTags: tags,
        ...(summary !== undefined ? { summary } : {}),
      });
    }
    await this.app.workspace.getLeaf(true).openFile(file);
  }

}
