import { ItemView, WorkspaceLeaf, TFile, setIcon, Platform } from "obsidian";
import type ClaudeCompanionPlugin from "../main";
import { inboxItems, typedInboxItems, type InboxFileEntry, type InboxItem } from "../sources/inbox";
import { ExtractError } from "../sources/extract";
import { SourcePropertiesError } from "../sources/sourceMarkdown";
import { wireUpItems, type WireUpEntry } from "../links/wireUp";
import type { BatchLinkApplyResult } from "../links/batch";
import { createInboxRefreshController, type InboxRefreshController } from "./inboxRefresh";
import { renderCompanionChrome } from "./companionChrome";
import { relativeTime } from "../conversations/store";
import type { QueuedEdit } from "../orders/editQueue";
import type { SemanticController } from "../semantic/controller";
import type { WorkspaceViews } from "./workspaceViews";

export const INBOX_VIEW_TYPE = "claude-inbox-view";
const INBOX_REFRESH_DEBOUNCE_MS = 100;
const ENRICHMENT_BATCH_ID = "source-enrichment:inbox-batch";

type InboxFeedbackState = "idle" | "running" | "success" | "error";

interface InboxFeedback {
  state: InboxFeedbackState;
  message: string;
}

type InboxEnrichOutcome = Awaited<ReturnType<WorkspaceViews["enrichInboxItem"]>>;

/** The plugin capabilities the Inbox uses. */
export type InboxHost = { semantic: () => Pick<SemanticController, "suspendReindex"> } & Pick<
  ClaudeCompanionPlugin,
  | "activity" | "batchRuns" | "clipperSetup" | "enrichDiagnostics" | "noteFlows"
  | "orders" | "organizeClippings" | "settings" | "shell"
  | "triageClippingsWithPicker" | "utilityRouting" | "views"
>;

function safeActivityDetail(value: string): string {
  return value
    .replace(/\bBearer\s+\S+/gi, "[redacted]")
    .replace(/\b(?:api[_-]?key|token)\s*[=:]\s*\S+/gi, "[redacted]")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 240);
}

const TYPED_LIST_LIMIT = 10;

/**
 * Source-inbox triage: everything the clipper dropped that isn't typed yet,
 * with one-tap enrich — plus a "wire up" section for enriched notes that
 * still mention other notes unlinked, so ingestion ends wired into the graph.
 * Built touch-first — on a phone this is the home base.
 */
export class InboxView extends ItemView {
  private inboxContent: HTMLElement | null = null;
  private disposeChrome: ((remove?: boolean) => void) | null = null;
  private disposeActivity: (() => void) | null = null;
  private enriching = new Set<string>();
  private linking = new Set<string>();
  private readonly refresh: InboxRefreshController;
  /** A bulk enrichment or link review is active; do not start another batch. */
  private batchOperation: "enrich" | "link" | null = null;
  /** Last completed batch result, kept visible after its links leave the list. */
  private linkSummary: string | null = null;
  private linkResult: BatchLinkApplyResult | null = null;
  /** Per-file feedback persists for failures so users can retry the exact item. */
  private enrichmentFeedback = new Map<string, InboxFeedback>();
  /** Status spans for the current render so batch progress updates rows without rescanning the Inbox. */
  private enrichmentStatusEls = new Map<string, HTMLElement>();
  /**
   * A large mobile note can take time to re-enter Obsidian's metadata cache
   * after its atomic rewrite. Keep successful paths typed in this view so a
   * stale cache cannot offer the same work again in the meantime.
   */
  private enrichedOptimistically = new Set<string>();
  /** One concise inline summary for the current or most recent Inbox operation. */
  private operationFeedback: InboxFeedback = { state: "idle", message: "Ready to enrich Inbox notes." };

  constructor(leaf: WorkspaceLeaf, private plugin: InboxHost) {
    super(leaf);
    this.refresh = createInboxRefreshController(
      () => void this.render(),
      {
        setTimeout: (callback, delayMs) => window.setTimeout(callback, delayMs),
        clearTimeout: (timer) => window.clearTimeout(timer),
      },
      INBOX_REFRESH_DEBOUNCE_MS,
    );
  }

  override getViewType(): string {
    return INBOX_VIEW_TYPE;
  }
  override getDisplayText(): string {
    return "Source inbox";
  }
  override getIcon(): string {
    return "inbox";
  }

  override async onOpen(): Promise<void> {
    this.registerEvent(this.app.vault.on("create", () => this.requestRefresh()));
    this.registerEvent(this.app.vault.on("delete", (file) => {
      this.enrichedOptimistically.delete(file.path);
      this.requestRefresh();
    }));
    this.registerEvent(this.app.vault.on("rename", (_file, oldPath) => {
      this.enrichedOptimistically.delete(oldPath);
      this.requestRefresh();
    }));
    this.registerEvent(this.app.metadataCache.on("changed", () => this.requestRefresh()));
    this.disposeActivity = this.plugin.activity.subscribe(() => this.requestRefresh());
    await this.render();
  }

  override async onClose(): Promise<void> {
    this.disposeChrome?.(false);
    this.disposeChrome = null;
    this.inboxContent = null;
    this.disposeActivity?.();
    this.disposeActivity = null;
    this.refresh.dispose();
  }

  /** The batch's final render reconciles every event emitted while it runs. */
  private requestRefresh(): void {
    if (this.batchOperation !== null) return;
    this.refresh.request();
  }

  private enrichmentBatch() {
    return this.plugin.activity.snapshot().records.find(record => record.id === ENRICHMENT_BATCH_ID);
  }

  private batchBusy(): boolean {
    return this.batchOperation !== null || this.enrichmentBatch()?.state === "running";
  }

  private entries(): InboxFileEntry[] {
    return this.app.vault.getFiles().map((f: TFile) => {
      const cached = this.app.metadataCache.getFileCache(f)?.frontmatter ?? undefined;
      if (cached?.source_enriched === true) this.enrichedOptimistically.delete(f.path);
      const frontmatter = this.enrichedOptimistically.has(f.path)
        ? { ...(cached ?? {}), source_enriched: true }
        : cached;
      return {
        path: f.path,
        basename: f.basename,
        ext: f.extension,
        frontmatter,
        mtime: f.stat?.mtime,
      };
    });
  }

  private pending(): InboxItem[] {
    return inboxItems(this.entries(), this.plugin.settings.sourceInboxFolder);
  }

  /** Auto-enrich types clips before they can be triaged; show them anyway. */
  private typed(): InboxItem[] {
    return typedInboxItems(this.entries(), this.plugin.settings.sourceInboxFolder, this.plugin.settings.clipOrganizedFolder);
  }

  async render(): Promise<void> {
    const generation = this.refresh.nextGeneration();
    if (!this.refresh.isCurrent(generation)) return;
    if (!this.inboxContent) {
      const pane = this.contentEl;
      pane.empty();
      pane.addClass("cc-inbox-view");
      this.disposeChrome = renderCompanionChrome(pane, "inbox", "Source Inbox", this.plugin.shell().companionChrome());
      this.inboxContent = pane.createDiv();
    }
    const root = this.inboxContent;
    root.empty();
    this.enrichmentStatusEls.clear();
    root.createDiv({ cls: "cc-eyebrow", text: "SOURCE INBOX" });
    this.renderProposedEdits(root);

    if (!this.plugin.settings.sourceCaptureEnabled) {
      root.createEl("p", {
        cls: "setting-item-description",
        text: "Source capture is off. Turn it on in Companion settings → Source capture.",
      });
      return;
    }

    this.renderOperationFeedback(root);

    const items = this.pending();
    const typed = this.typed();
    if (items.length === 0) {
      root.createEl("p", {
        cls: "setting-item-description",
        text: typed.length > 0
          ? `Inbox zero — every clip in “${this.plugin.settings.sourceInboxFolder}” is typed already.`
          : `Inbox zero — nothing in “${this.plugin.settings.sourceInboxFolder}” needs typing. Clip something and it'll show up here.`,
      });
      if (this.plugin.clipperSetup().setupNeeded()) {
        const clipper = root.createEl("button", { cls: "cc-inbox-clipper-setup", text: "Set up Web Clipper" });
        clipper.addEventListener("click", () => this.plugin.clipperSetup().openSetup());
      }
    } else {
      const bar = root.createDiv({ cls: "cc-inbox-bar" });
      bar.createSpan({
        cls: "cc-inbox-count",
        text: `${items.length} to type`,
        attr: { role: "status", "aria-live": "polite" },
      });
      bar.createSpan({ cls: "cc-inbox-backend", text: `Utility: ${this.plugin.utilityRouting().backendLabel()}` });
      const all = bar.createEl("button", { cls: "cc-inbox-enrich-all", text: "Enrich all" });
      all.disabled = this.batchBusy();
      all.addEventListener("click", () => void this.enrichAll(items));

      const list = root.createDiv({ cls: "cc-inbox-list" });
      for (const item of items) {
        this.renderInboxRow(list, item, {
          meta: { cls: `cc-inbox-type cc-inbox-type-${item.type}`, text: item.type },
          action: {
            icon: this.enriching.has(item.path) ? "loader" : "wand-sparkles",
            label: `Enrich ${item.basename}`,
            disabled: this.enriching.has(item.path) || this.batchBusy(),
            onClick: () => void this.enrichOne(item),
          },
          feedback: true,
        });
      }
    }

    this.renderTyped(root, typed);
    this.renderThemes(root);

    // Wire-up section: enriched notes that mention other notes without linking
    // them. Async (mention scan reads bodies) — guarded against stale renders.
    void this.renderWireUp(root, generation);
  }

  /** Edits a standing order proposed; nothing is written until the user reviews them. */
  private renderProposedEdits(root: HTMLElement): void {
    const queue = this.plugin.orders().listQueuedEdits();
    if (queue.length === 0) return;
    const section = root.createDiv({ cls: "cc-inbox-orders" });
    section.createDiv({ cls: "cc-eyebrow", text: "PROPOSED EDITS" });
    const list = section.createDiv({ cls: "cc-inbox-list" });
    for (const item of queue) this.renderProposedEdit(list, item);
  }

  private renderProposedEdit(list: HTMLElement, item: QueuedEdit): void {
    const target = this.app.vault.getAbstractFileByPath(item.path);
    const file = target instanceof TFile ? target : null;
    const row = list.createDiv({ cls: "cc-inbox-row cc-inbox-order-edit" });
    const open = row.createEl("button", { cls: "cc-inbox-open" });
    open.createSpan({ cls: "cc-inbox-name", text: file?.basename ?? item.path });
    open.addEventListener("click", () => {
      if (file) void this.app.workspace.getLeaf(false).openFile(file);
    });
    const detail = row.createDiv({ cls: "cc-inbox-order-detail" });
    detail.createDiv({ cls: "cc-inbox-order-meta", text: `${item.orderName} · ${relativeTime(item.createdAt)}` });
    if (item.description) detail.createDiv({ cls: "cc-inbox-order-description", text: item.description });
    if (file) {
      const review = row.createEl("button", { cls: "cc-inbox-order-review mod-cta", text: "Review" });
      review.addEventListener("click", () => void this.plugin.orders().reviewQueuedEdit(item.id));
    } else {
      row.createSpan({ cls: "cc-inbox-order-missing", text: "Note missing" });
    }
    const discard = row.createEl("button", { cls: "cc-inbox-order-discard", text: "Discard" });
    discard.addEventListener("click", () => void this.plugin.orders().discardQueuedEdit(item.id));
  }

  /** Enriched clips still in the inbox, newest first; organizing files them into folders. */
  private renderTyped(root: HTMLElement, typed: InboxItem[]): void {
    if (typed.length === 0) return;
    const section = root.createDiv({ cls: "cc-inbox-typed" });
    const header = section.createDiv({ cls: "cc-inbox-typed-header" });
    header.createDiv({ cls: "cc-eyebrow", text: "ENRICHED" });
    header.createSpan({
      cls: "cc-inbox-typed-count",
      text: `${typed.length} enriched`,
      attr: { role: "status", "aria-live": "polite" },
    });
    const organize = header.createEl("button", { cls: "cc-inbox-organize", text: "Organize into folders" });
    organize.disabled = this.batchBusy();
    organize.addEventListener("click", () => void this.plugin.organizeClippings());
    const list = section.createDiv({ cls: "cc-inbox-list" });
    for (const item of typed.slice(0, TYPED_LIST_LIMIT)) {
      this.renderInboxRow(list, item, {
        meta: {
          cls: `cc-inbox-type cc-inbox-type-${item.type}`,
          text: item.needsTranscript ? "video · Transcript summary unavailable" : item.type,
        },
      });
    }
  }

  /** Stays visible after Organize empties the inbox; the triage board is not a clip. */
  private renderThemes(root: HTMLElement): void {
    const { sourceInboxFolder, clipOrganizedFolder } = this.plugin.settings;
    const folders = [sourceInboxFolder, clipOrganizedFolder].map((f) => f.replace(/\/+$/, "")).filter(Boolean);
    const hasClips = this.entries().some((e) =>
      e.ext === "md" &&
      e.frontmatter?.source_enriched === true &&
      e.frontmatter?.type !== "triage" &&
      folders.some((f) => e.path.startsWith(`${f}/`)));
    if (!hasClips) return;
    const section = root.createDiv({ cls: "cc-inbox-themes" });
    const header = section.createDiv({ cls: "cc-inbox-typed-header" });
    header.createDiv({ cls: "cc-eyebrow", text: "RESEARCH THEMES" });
    const run = header.createEl("button", { cls: "cc-inbox-themes-run", text: "Find research themes…" });
    run.disabled = this.batchBusy();
    run.addEventListener("click", () => void this.plugin.triageClippingsWithPicker());
  }

  /**
   * One Inbox list row: the open-note button (name + optional meta chip), an
   * optional action button, and optional per-file feedback — shared by the
   * pending, typed, and link-review lists so the DOM stays identical across
   * them.
   */
  private renderInboxRow(
    list: HTMLElement,
    item: { path: string; basename: string },
    opts: {
      meta?: { cls: string; text: string };
      action?: { icon: string; label: string; disabled: boolean; onClick: () => void };
      feedback?: boolean;
    },
  ): HTMLElement {
    const row = list.createDiv({ cls: "cc-inbox-row" });
    const open = row.createEl("button", { cls: "cc-inbox-open" });
    open.createSpan({ cls: "cc-inbox-name", text: item.basename });
    if (opts.meta) open.createSpan({ cls: opts.meta.cls, text: opts.meta.text });
    open.addEventListener("click", () => {
      const f = this.app.vault.getAbstractFileByPath(item.path);
      if (f instanceof TFile) void this.app.workspace.getLeaf(false).openFile(f);
    });

    if (opts.action) {
      const action = opts.action;
      const btn = row.createEl("button", {
        cls: "cc-inbox-enrich",
        attr: { "aria-label": action.label },
      });
      setIcon(btn, action.icon);
      btn.disabled = action.disabled;
      btn.addEventListener("click", () => action.onClick());
    }
    if (opts.feedback) this.renderFileFeedback(row, item.path);
    return row;
  }

  private enrichedInboxFiles(): TFile[] {
    const inbox = this.plugin.settings.sourceInboxFolder.replace(/\/+$/, "");
    if (!inbox) return [];
    const files: TFile[] = [];
    for (const f of this.app.vault.getMarkdownFiles()) {
      if (f.path === inbox || !f.path.startsWith(`${inbox}/`)) continue;
      const fm = this.app.metadataCache.getFileCache(f)?.frontmatter;
      if (fm?.source_enriched !== true) continue;
      files.push(f);
    }
    return files;
  }

  private renderOperationFeedback(root: HTMLElement): void {
    const batch = this.enrichmentBatch();
    let feedback = this.operationFeedback;
    if (batch && (batch.state === "running" || feedback.state === "idle")) {
      if (batch.state === "running") feedback = { state: "running", message: `Enriching ${batch.total ?? "Inbox"} note${batch.total === 1 ? "" : "s"}…` };
      else if (batch.state === "succeeded") feedback = { state: "success", message: `Typed ${batch.succeeded} source note${batch.succeeded === 1 ? "" : "s"}.` };
      else if (batch.state === "needs-attention") feedback = { state: "error", message: "Inbox enrichment needs attention. Open activity for details." };
    }
    root.createEl("p", {
      cls: `cc-inbox-operation-status cc-inbox-operation-${feedback.state}`,
      text: feedback.message,
      attr: { role: "status", "aria-live": "polite" },
    });
  }

  private renderFileFeedback(row: HTMLElement, path: string): void {
    const batch = this.enrichmentBatch();
    const detail = batch?.details.filter(item => item.key === path).at(-1);
    const known = this.enrichmentFeedback.get(path) ?? this.batchRunFeedback(path);
    const feedback = batch?.state === "running"
      ? known?.state === "error"
        ? known
        : detail?.state === "error"
          ? { state: "error" as const, message: `Couldn't enrich — ${detail.message}` }
          : detail?.state === "success"
            ? { state: "success" as const, message: detail.message }
            : { state: "running" as const, message: batch.currentItem === path ? "Enriching…" : "Waiting…" }
      : known ?? (detail?.state === "error"
        ? { state: "error" as const, message: `Couldn't enrich — ${detail.message}` }
        : { state: "idle" as const, message: "Ready" });
    const el = row.createSpan({
      cls: `cc-inbox-enrichment-status cc-inbox-enrichment-${feedback.state}`,
      text: feedback.message,
      attr: { role: "status", "aria-live": "polite" },
    });
    this.enrichmentStatusEls.set(path, el);
  }

  /** Where a note stands in a submitted batch. */
  private batchRunFeedback(path: string): InboxFeedback | undefined {
    const runs = this.plugin.batchRuns();
    if (runs.waiting("enrich").has(path)) return { state: "running", message: "Waiting for batch results" };
    const failure = runs.failure("enrich", path);
    return failure === undefined ? undefined : { state: "error", message: `Couldn't enrich — ${safeActivityDetail(failure)}` };
  }

  private updateFileFeedbackEl(path: string, feedback: InboxFeedback): void {
    const el = this.enrichmentStatusEls.get(path);
    if (!el) return;
    el.className = `cc-inbox-enrichment-status cc-inbox-enrichment-${feedback.state}`;
    el.textContent = feedback.message;
  }

  private setOperationFeedback(state: InboxFeedbackState, message: string): void {
    this.operationFeedback = { state, message };
  }

  /** Rendering must not strand an Inbox operation if the view is closing or repainting fails. */
  private async renderSafely(): Promise<void> {
    try {
      await this.render();
    } catch {
      // A transient render failure can leave stale disabled controls in place.
      // Retry once after operation state has changed, but never turn a click
      // handler into an unhandled rejection while this view is closing.
      try {
        await this.render();
      } catch {
        // A disposed view needs no further repaint; the operation's finally
        // path has still released its in-memory state for a future view.
      }
    }
  }

  private async renderWireUp(root: HTMLElement, generation: number): Promise<void> {
    const inbox = this.plugin.settings.sourceInboxFolder.replace(/\/+$/, "");
    if (!inbox) return;
    const files = this.enrichedInboxFiles();
    const entries: WireUpEntry[] = [];
    for (const f of files) {
      if (!this.refresh.isCurrent(generation)) return;
      const fm = this.app.metadataCache.getFileCache(f)?.frontmatter;
      try {
        const content = await this.app.vault.cachedRead(f);
        if (!this.refresh.isCurrent(generation)) return;
        entries.push({
          path: f.path,
          basename: f.basename,
          ext: f.extension,
          frontmatter: fm,
          content,
        });
      } catch {
        if (!this.refresh.isCurrent(generation)) return;
        // A file can vanish or become unreadable while scanning; any stored
        // batch result keeps its actionable error details visible below.
      }
    }
    const items = wireUpItems(entries, this.plugin.noteFlows().linkCandidates(), inbox);
    if ((items.length === 0 && !this.linkSummary) || !this.refresh.isCurrent(generation)) return;

    const section = root.createDiv({ cls: "cc-inbox-wireup" });
    const header = section.createDiv({ cls: "cc-inbox-wireup-header" });
    header.createDiv({ cls: "cc-eyebrow", text: "WIRE INTO THE GRAPH" });
    if (items.length > 0 || this.linkSummary) {
      const mentions = items.reduce((total, item) => total + item.mentionCount, 0);
      header.createSpan({
        cls: "cc-inbox-wireup-count",
        text: `${items.length} note${items.length === 1 ? "" : "s"} · ${mentions} mention${mentions === 1 ? "" : "s"}`,
        attr: { role: "status", "aria-live": "polite" },
      });
      const reviewAll = header.createEl("button", { cls: "cc-inbox-review-all", text: "Review all links" });
      reviewAll.disabled = this.batchBusy();
      reviewAll.addEventListener("click", () => void this.reviewAllLinks());
    }
    if (this.linkSummary) {
      section.createEl("p", {
        cls: "cc-inbox-link-summary",
        text: this.linkSummary,
        attr: { role: "status", "aria-live": "polite" },
      });
    }
    this.renderLinkResultDetails(section);
    if (items.length === 0) return;

    const list = section.createDiv({ cls: "cc-inbox-list" });
    for (const item of items) {
      this.renderInboxRow(list, item, {
        meta: { cls: "cc-inbox-mentions", text: `${item.mentionCount} mention${item.mentionCount === 1 ? "" : "s"}` },
        action: {
          icon: this.linking.has(item.path) ? "loader" : "link",
          label: `Review link suggestions for ${item.basename}`,
          disabled: this.batchBusy() || this.linking.has(item.path),
          onClick: () => void this.reviewOneLinks(item.path, item.basename),
        },
      });
    }
  }

  private async reviewOneLinks(path: string, basename: string): Promise<void> {
    if (this.batchBusy() || this.linking.has(path)) return;
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) return;
    this.linking.add(path);
    this.setOperationFeedback("running", `Reviewing links for ${basename}…`);
    try {
      await this.renderSafely();
      await this.plugin.noteFlows().reviewLinkSuggestions(file);
      this.setOperationFeedback("success", `Reviewed links for ${basename}.`);
    } catch (error) {
      const detail = safeActivityDetail(error instanceof Error ? error.message : String(error));
      this.setOperationFeedback("error", `Couldn't review links for ${basename} — ${detail}`);
    } finally {
      this.linking.delete(path);
      await this.renderSafely();
    }
  }

  private async enrichOne(item: InboxItem, fromBatch = false): Promise<InboxEnrichOutcome> {
    if ((!fromBatch && this.batchBusy()) || this.enriching.has(item.path)) {
      return { status: "skipped", reason: `${item.basename} is already being enriched.` };
    }
    const f = this.app.vault.getAbstractFileByPath(item.path);
    if (!(f instanceof TFile)) return { status: "skipped", reason: `${item.basename} is no longer in the Inbox.` };
    this.enriching.add(item.path);
    this.enrichmentFeedback.set(item.path, { state: "running", message: "Enriching…" });
    if (!fromBatch) this.setOperationFeedback("running", `Enriching ${item.basename}…`);
    try {
      if (!fromBatch) await this.renderSafely();
      const outcome = await this.plugin.views().enrichInboxItem(f, { inline: true, refreshInboxViews: !fromBatch });
      if (outcome.status === "enriched") {
        this.enrichedOptimistically.add(item.path);
        this.enrichmentFeedback.delete(item.path);
        if (!fromBatch) this.plugin.activity.resolveFailure(ENRICHMENT_BATCH_ID, item.path, "Enriched");
        if (!fromBatch) this.setOperationFeedback("success", `Typed source note: ${item.basename}.`);
        return outcome;
      }
      const detail = outcome.status === "failed" ? outcome.error.message : outcome.reason;
      this.enrichmentFeedback.set(item.path, { state: "error", message: `Couldn't enrich — ${detail}` });
      if (!fromBatch) this.setOperationFeedback("error", `Couldn't enrich ${item.basename} — ${detail}`);
      return outcome;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.enrichmentFeedback.set(item.path, { state: "error", message: `Couldn't enrich — ${detail}` });
      if (!fromBatch) this.setOperationFeedback("error", `Couldn't enrich ${item.basename} — ${detail}`);
      return { status: "failed", error: error instanceof Error ? error : new Error(detail) };
    } finally {
      this.enriching.delete(item.path);
      if (!fromBatch) await this.renderSafely();
    }
  }

  private async enrichAll(items: InboxItem[]): Promise<void> {
    if (this.batchBusy()) return;
    const rest = this.plugin.batchRuns().enabled() ? await this.submitBatch(items) : items;
    if (rest.length > 0) await this.enrichEach(rest);
  }

  /** Submits the notes as a batch; resolves to the ones left to enrich one at a time. */
  private async submitBatch(items: InboxItem[]): Promise<InboxItem[]> {
    this.batchOperation = "enrich";
    this.setOperationFeedback("running", `Preparing ${items.length} note${items.length === 1 ? "" : "s"} for a batch…`);
    let rest: InboxItem[] = [];
    try {
      for (const item of items) this.enrichmentFeedback.delete(item.path);
      await this.renderSafely();
      const started = await this.plugin.batchRuns().start("enrich", items.map(({ path }) => path));
      const left = new Set(started.rest);
      rest = items.filter(({ path }) => left.has(path));
      const failed = [...started.handled.values()].filter(({ ok }) => !ok).length;
      const waiting = started.waiting.length;
      this.setOperationFeedback(failed > 0 ? "error" : "success", [
        waiting > 0 ? `${waiting} note${waiting === 1 ? " is" : "s are"} waiting for batch results.` : "",
        failed > 0 ? `${failed} failed.` : "",
      ].filter(Boolean).join(" ") || `Typed ${started.handled.size} source note${started.handled.size === 1 ? "" : "s"}.`);
    } catch (error) {
      this.setOperationFeedback("error", `Inbox enrichment stopped — ${safeActivityDetail(error instanceof Error ? error.message : String(error))}`);
    } finally {
      this.batchOperation = null;
    }
    if (rest.length === 0) await this.renderSafely();
    return rest;
  }

  private async enrichEach(items: InboxItem[]): Promise<void> {
    this.batchOperation = "enrich";
    const releaseReindex = this.plugin.semantic().suspendReindex();
    this.setOperationFeedback("running", `Enriching ${items.length} note${items.length === 1 ? "" : "s"}…`);
    const activityId = this.plugin.activity.start({
      id: ENRICHMENT_BATCH_ID,
      kind: "source-enrichment",
      title: "Enriching Inbox",
      total: items.length,
    });
    this.plugin.enrichDiagnostics.log("batch-start", { n: items.length });
    let enriched = 0;
    let failed = 0;
    let completed = 0;
    let notAttempted = 0;
    let providerFailure = false;
    try {
      for (const item of items) this.enrichmentFeedback.delete(item.path);
      await this.renderSafely();
      for (const item of items) {
        let outcome: InboxEnrichOutcome;
        try {
          this.plugin.activity.update(activityId, { currentItem: item.path });
          this.updateFileFeedbackEl(item.path, { state: "running", message: "Enriching…" });
          outcome = await this.enrichOne(item, true);
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          this.enrichmentFeedback.set(item.path, { state: "error", message: `Couldn't enrich — ${detail}` });
          outcome = { status: "failed", error: error instanceof Error ? error : new Error(detail) };
        }
        completed++;
        if (outcome.status === "enriched") {
          enriched++;
          this.updateFileFeedbackEl(item.path, { state: "success", message: "Enriched" });
          this.plugin.activity.update(activityId, {
            completed,
            succeeded: enriched,
            failed,
            details: [{ key: item.path, label: item.path, message: "Enriched", state: "success" }],
          });
        } else {
          failed++;
          if (outcome.status !== "failed" || !(outcome.error instanceof SourcePropertiesError)) providerFailure = true;
          const detail = safeActivityDetail(outcome.status === "failed" ? outcome.error.message : outcome.reason);
          const errorFeedback: InboxFeedback = { state: "error", message: `Couldn't enrich — ${detail}` };
          this.enrichmentFeedback.set(item.path, errorFeedback);
          this.updateFileFeedbackEl(item.path, errorFeedback);
          this.plugin.activity.update(activityId, {
            completed,
            succeeded: enriched,
            failed,
            details: [{ key: item.path, label: item.path, message: detail, state: "error" }],
          });
        }
        if (Platform.isMobile && outcome.status === "failed" && outcome.error instanceof ExtractError) {
          notAttempted = items.length - completed;
          break;
        }
      }
      this.setOperationFeedback(
        failed === 0 ? "success" : "error",
        notAttempted > 0
          ? `Inbox enrichment stopped after invalid model output; ${notAttempted} note${notAttempted === 1 ? " was" : "s were"} not attempted.`
          : failed === 0
          ? `Typed ${enriched} source note${enriched === 1 ? "" : "s"}.`
          : `Typed ${enriched} of ${items.length} source notes; ${failed} failed.`,
      );
      if (failed === 0) {
        this.plugin.activity.finish(activityId, {
          completed,
          succeeded: enriched,
          failed,
          ...(this.plugin.settings.enrichmentDiagnostics
            ? { recovery: [{ id: "copy-diagnostics", label: "Copy enrichment log", kind: "copy-details" }] }
            : {}),
        });
      } else {
        this.plugin.activity.fail(activityId, {
          completed,
          succeeded: enriched,
          failed,
          ...(notAttempted > 0 ? { technicalDetails: `${notAttempted} note${notAttempted === 1 ? " was" : "s were"} not attempted after repeated invalid model output.` } : {}),
          recovery: [
            { id: "review-inbox-failures", label: "Review failed notes", kind: "retry" },
            ...(providerFailure ? [{ id: "utility-settings", label: "Open utility settings", kind: "settings" as const }] : []),
            ...(this.plugin.settings.enrichmentDiagnostics
              ? [{ id: "copy-diagnostics", label: "Copy enrichment log", kind: "copy-details" as const }]
              : []),
          ],
        });
      }
    } catch (error) {
      const detail = safeActivityDetail(error instanceof Error ? error.message : String(error));
      this.plugin.activity.fail(activityId, {
        completed,
        succeeded: enriched,
        failed: Math.max(failed, 1),
        technicalDetails: detail,
        recovery: [
          { id: "review-inbox-failures", label: "Review failed notes", kind: "retry" },
          ...(this.plugin.settings.enrichmentDiagnostics
            ? [{ id: "copy-diagnostics", label: "Copy enrichment log", kind: "copy-details" as const }]
            : []),
        ],
      });
      this.setOperationFeedback("error", `Inbox enrichment stopped — ${detail}`);
    } finally {
      releaseReindex();
      this.plugin.enrichDiagnostics.log("batch-end", { completed, enriched, failed });
      this.batchOperation = null;
      await this.renderSafely();
    }
  }

  private async reviewAllLinks(): Promise<void> {
    if (this.batchBusy()) return;
    this.batchOperation = "link";
    this.linkSummary = null;
    this.linkResult = null;
    this.setOperationFeedback("running", "Reviewing Inbox link suggestions…");
    try {
      await this.renderSafely();
      const result = await this.plugin.noteFlows().reviewInboxLinkSuggestions(this.enrichedInboxFiles());
      if (result) {
        this.linkSummary = this.describeLinkResult(result);
        this.linkResult = result;
        this.setOperationFeedback(result.conflicts.length > 0 || result.failures.length > 0 ? "error" : "success", this.linkSummary);
      } else {
        this.setOperationFeedback("success", "No Inbox link changes were applied.");
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.linkSummary = `Couldn't review links — ${detail}`;
      this.setOperationFeedback("error", this.linkSummary);
    } finally {
      this.batchOperation = null;
      await this.renderSafely();
    }
  }

  private describeLinkResult(result: BatchLinkApplyResult): string {
    const summary = result.appliedHunks > 0
      ? `Linked ${result.appliedHunks} mention${result.appliedHunks === 1 ? "" : "s"} in ${result.appliedFiles} note${result.appliedFiles === 1 ? "" : "s"}.`
      : "No link changes were applied.";
    const conflicts = result.conflicts.length > 0
      ? ` ${result.conflicts.length} note${result.conflicts.length === 1 ? " changed" : "s changed"} during review.`
      : "";
    const failures = result.failures.length > 0
      ? ` ${result.failures.length} note${result.failures.length === 1 ? " failed" : "s failed"}.`
      : "";
    return summary + conflicts + failures;
  }

  private renderLinkResultDetails(section: HTMLElement): void {
    if (!this.linkResult || (this.linkResult.conflicts.length === 0 && this.linkResult.failures.length === 0)) return;
    const details = section.createDiv({ cls: "cc-inbox-link-result-details" });
    if (this.linkResult.conflicts.length > 0) {
      details.createDiv({ cls: "cc-inbox-link-result-label", text: "Changed during review" });
      const list = details.createEl("ul", { cls: "cc-inbox-link-result-list" });
      for (const path of this.linkResult.conflicts) list.createEl("li", { text: path });
    }
    if (this.linkResult.failures.length > 0) {
      details.createDiv({ cls: "cc-inbox-link-result-label", text: "Could not complete" });
      const list = details.createEl("ul", { cls: "cc-inbox-link-result-list" });
      for (const failure of this.linkResult.failures) list.createEl("li", { text: `${failure.path}: ${failure.message}` });
    }
  }
}
