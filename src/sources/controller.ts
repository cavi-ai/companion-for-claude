import type { PluginSettings } from "../types";
import type { EnrichDeps } from "./enrich";
import { ClipPageError, enrichCapture, findSourceSidecar } from "./enrich";
import { isEmptySource, isSourceEnriched, managedNoteType, shouldEnrich } from "./watcher";
import { parseClipUrl } from "./detect";
import { KeyedSerialQueue } from "./keyedSerialQueue";
import { errorHint, type ErrorHintProvider } from "../providers/errorHints";
import { UtilityUnavailableError } from "../providers/endpointPolicy";
import type { EnrichDiagnostics } from "./enrichDiagnostics";
import { TFile } from "obsidian";
import { applySourceFrontmatter } from "./frontmatterMerge";
import { prepareSourceMarkdown, SourcePropertiesError } from "./sourceMarkdown";
import { ENRICHED_AT_KEY } from "./sourceNote";
import { extractResearchSourceEnrichment } from "../research/enrichSource";
import type { WebCapture } from "../research/webCapture";
import { BATCH_NOTE_CHANGED } from "../providers/batchRuns";
import type { BufferedCompletionInput, ProviderSelection as ResolvedSelection } from "../providers/router";
import { fnv1aFingerprint } from "../hashing";

export interface FileRef {
  path: string;
  basename: string;
  extension: string;
  stat: { size: number };
}

export type EnrichRunOutcome =
  | { status: "enriched" }
  | { status: "skipped"; reason: string }
  | { status: "failed"; error: Error };

interface ProviderSelection {
  provider: { id: ErrorHintProvider };
  endpoint?: string;
}

/** Runs enrichment against the submitted note and inspects its prepared model inputs. */
interface EnrichVia {
  selection: ProviderSelection;
  original: string;
  inspectInputs: (hash: string) => void;
  answer: (input: BufferedCompletionInput) => Promise<string>;
}

/** Stops an enrichment at its first model call, before anything is written. */
class FirstRequest extends Error {
  constructor(readonly input: BufferedCompletionInput) {
    super("Enrichment stopped at its first model request.");
  }
}

export function sourceActivityDetail(value: string): string {
  return value
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^/\s?#]*@/gi, "$1")
    .replace(/\bBearer\s+\S+/gi, "[redacted]")
    .replace(/\b(?:api[_-]?key|token|password)\s*[=:]\s*\S+/gi, "[redacted]")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 500);
}

export interface SourceEnrichmentControllerDeps {
  settings: () => PluginSettings;
  resolveTags: (tags: string[]) => string[];
  saveSettings: () => Promise<void>;
  isMobile: boolean;
  mobileSourceNoteMaxBytes: number;

  enrichApp: EnrichDeps["app"];
  /** Reads the source page of a clip that arrived empty; absent where no DOM is available. */
  captureWeb?: WebCapture | undefined;
  fetchTranscript?: EnrichDeps["fetchTranscript"];
  vault: {
    cachedRead: (path: string) => Promise<string>;
  };
  activity: () => {
    start(opts: Record<string, unknown>): string;
    finish(id: string, data: Record<string, unknown>): void;
    fail(id: string, data: Record<string, unknown>): void;
  };
  enrichDiagnostics: () => EnrichDiagnostics;
  router: () => {
    utilitySelection(): Promise<ProviderSelection>;
    completeResolved(
      selection: ProviderSelection,
      opts: Record<string, unknown>,
    ): Promise<{ text: string }>;
  };

  suspendReindex: () => () => void;
  isUtilityLifecycleActive: (generation: number) => boolean;
  assertUtilityLifecycleActive: (generation: number) => void;
  utilityLifecycleEnded: () => boolean;
  utilityLifecycleGeneration: () => number;

  onEnrichQueueIdle: () => void;
  notice: (msg: string, timeout?: number) => void;
  openChoiceModal: (opts: {
    title: string;
    message: string;
    buttons: Array<{ label: string; value: "allow" | "deny"; cta?: boolean }>;
    fallback: "allow" | "deny";
    onChoice: (choice: "allow" | "deny") => void;
  }) => { close(): void };
}

export class SourceEnrichmentController {
  private enrichTimers = new Map<string, number>();
  private enrichPending = new Map<string, FileRef>();
  private enrichQueueRunning = false;
  private enrichedSinceIdle = false;
  private _coordinator: KeyedSerialQueue<string, EnrichRunOutcome> | undefined;
  private enrichRecentlyWritten = new Set<string>();
  private enrichRecentlyWrittenExpiryTimers = new Map<string, number>();
  private sourceCaptureConsentModal: { close(): void } | null = null;
  private sourceCaptureConsentInFlight: Promise<boolean> | null = null;

  constructor(private readonly deps: SourceEnrichmentControllerDeps) {}

  resetLifecycle(): void {
    this._coordinator = new KeyedSerialQueue<string, EnrichRunOutcome>();
    this.sourceCaptureConsentModal = null;
    this.sourceCaptureConsentInFlight = null;
  }

  destroy(): void {
    this.sourceCaptureConsentModal?.close();
    this.sourceCaptureConsentModal = null;
    for (const timer of this.enrichTimers.values()) window.clearTimeout(timer);
    this.enrichTimers.clear();
    this.enrichPending.clear();
    this._coordinator = undefined;
    for (const timer of this.enrichRecentlyWrittenExpiryTimers.values()) window.clearTimeout(timer);
    this.enrichRecentlyWrittenExpiryTimers.clear();
    this.enrichRecentlyWritten.clear();
  }

  get recentlyWritten(): ReadonlySet<string> {
    return this.enrichRecentlyWritten;
  }

  queueEnrich(file: FileRef): void {
    if (this.deps.utilityLifecycleEnded()) return;
    const path = file.path;
    const prev = this.enrichTimers.get(path);
    if (prev) window.clearTimeout(prev);
    this.enrichTimers.set(
      path,
      window.setTimeout(() => {
        this.enrichTimers.delete(path);
        if (this.deps.utilityLifecycleEnded()) return;
        this.enrichPending.set(path, file);
        void this.drainEnrichQueue();
      }, 1500),
    );
  }

  private async drainEnrichQueue(): Promise<void> {
    if (this.enrichQueueRunning || this.deps.utilityLifecycleEnded()) return;
    this.enrichQueueRunning = true;
    const release = this.deps.suspendReindex();
    try {
      while (!this.deps.utilityLifecycleEnded()) {
        const next = this.enrichPending.entries().next().value;
        if (!next) break;
        const [path, file] = next;
        this.enrichPending.delete(path);
        try {
          const outcome = await this.enrichFile(file, true, "automatic");
          if (outcome.status === "enriched") this.enrichedSinceIdle = true;
        } catch (error) {
          if (!this.deps.isUtilityLifecycleActive(this.deps.utilityLifecycleGeneration())) continue;
          const detail = sourceActivityDetail(error instanceof Error ? error.message : String(error));
          console.warn("[companion] automatic source enrichment failed", error);
          const activityId = this.deps.activity().start({
            id: `source-enrichment:auto:${path}`,
            kind: "source-enrichment",
            title: `Enriching ${file.basename}`,
            total: 1,
          });
          this.deps.activity().fail(activityId, {
            completed: 1,
            failed: 1,
            technicalDetails: detail,
            details: [{ label: path, message: detail, state: "error" }],
            recovery: [
              { id: "review-inbox-failures", label: "Open Source Inbox", kind: "retry" },
              ...(error instanceof SourcePropertiesError ? [] : [{ id: "utility-settings", label: "Open utility settings", kind: "settings" }]),
            ],
          });
        }
      }
    } finally {
      release();
      this.enrichQueueRunning = false;
      if (!this.deps.utilityLifecycleEnded() && this.enrichPending.size > 0) void this.drainEnrichQueue();
      else if (!this.deps.utilityLifecycleEnded() && this.enrichedSinceIdle) {
        this.enrichedSinceIdle = false;
        try {
          this.deps.onEnrichQueueIdle();
        } catch (error) {
          console.debug("[companion] enrichment idle hook failed", error);
        }
      }
    }
  }

  /** The first model request enriching a file would send, or the outcome when the file needs none. */
  async firstEnrichRequest(file: FileRef, original: string, selection: ProviderSelection): Promise<{ request: BufferedCompletionInput; inputHash: string } | EnrichRunOutcome> {
    let inputHash: string | undefined;
    try {
      return await this.enrichFile(file, false, "manual", {
        selection,
        original,
        inspectInputs: (hash) => { inputHash = hash; },
        answer: (input) => Promise.reject(new FirstRequest(input)),
      }, `first-request:${file.path}`);
    } catch (error) {
      if (error instanceof FirstRequest && inputHash !== undefined) return { request: error.input, inputHash };
      throw error;
    }
  }

  /** Replays the batch reply and gets current-session approval for any follow-up. */
  enrichWithReply(file: FileRef, reply: string, selection: ResolvedSelection, original: string, inputHash: string | undefined): Promise<EnrichRunOutcome> {
    const generation = this.deps.utilityLifecycleGeneration();
    let first = true;
    return this.enrichFile(file, false, "manual", {
      selection,
      original,
      inspectInputs: (hash) => {
        if (hash !== inputHash) throw new Error("The source content changed after submission. Retry enrichment from the Source Inbox.");
      },
      answer: async (input) => {
        if (first) {
          first = false;
          return reply;
        }
        const approved = await this.deps.router().utilitySelection();
        this.deps.assertUtilityLifecycleActive(generation);
        if (approved.provider.id !== selection.provider.id || approved.endpoint !== selection.endpoint) {
          throw new Error("The batch provider is no longer selected for utility work. Retry enrichment from the Source Inbox.");
        }
        const repairSelection = { ...approved, model: selection.model };
        return (await this.deps.router().completeResolved(repairSelection, input)).text;
      },
    });
  }

  enrichFile(file: FileRef, notify = true, trigger: "manual" | "automatic" = "manual", via?: EnrichVia, key = file.path): Promise<EnrichRunOutcome> {
    const lifecycleGeneration = this.deps.utilityLifecycleGeneration();
    const coordinator = this._coordinator ??= new KeyedSerialQueue<string, EnrichRunOutcome>();
    return coordinator.run(key, async () => {
      if (!this.deps.isUtilityLifecycleActive(lifecycleGeneration)) {
        return {
          status: "failed",
          error: new Error("Companion unloaded before source enrichment started; no content was sent."),
        };
      }
      return this.performEnrichFile(file, notify, trigger, via);
    });
  }

  /**
   * Enrich a research-source note created outside the inbox (chat imports,
   * discovery): summary / key claims / topics from its captured content,
   * merged additively so the research record keys stay untouched. Same consent
   * and endpoint gates as inbox enrichment.
   */
  enrichResearchSource(file: FileRef): Promise<EnrichRunOutcome> {
    const lifecycleGeneration = this.deps.utilityLifecycleGeneration();
    const coordinator = this._coordinator ??= new KeyedSerialQueue<string, EnrichRunOutcome>();
    return coordinator.run(`research:${file.path}`, async () => {
      if (!this.deps.isUtilityLifecycleActive(lifecycleGeneration)) {
        return {
          status: "failed",
          error: new Error("Companion unloaded before source enrichment started; no content was sent."),
        };
      }
      return this.performEnrichResearchSource(file, lifecycleGeneration);
    });
  }

  private async performEnrichResearchSource(file: FileRef, lifecycleGeneration: number, reprocess = false): Promise<EnrichRunOutcome> {
    const sizeFailure = this.mobileSourceSizeFailure(file);
    if (sizeFailure) return sizeFailure;
    if (file.extension !== "md") return { status: "skipped", reason: `${file.basename} is not a markdown note.` };
    if (this.deps.settings().sourceCaptureConsent === "deny") {
      return { status: "skipped", reason: "Automatic source enrichment is set to manual only." };
    }
    if (this.deps.settings().sourceCaptureConsent !== "allow" && !(await this.askSourceCaptureConsent())) {
      return { status: "skipped", reason: "Automatic source enrichment was not approved." };
    }
    const activityId = this.deps.activity().start({
      id: `source-enrichment:research:${file.path}`,
      kind: "source-enrichment",
      title: `Enriching ${file.basename}`,
      total: 1,
    });
    try {
      const original = await this.deps.vault.cachedRead(file.path);
      const { content, properties } = prepareSourceMarkdown(original);
      if (properties.type !== "research-source") throw new Error("Expected a research source note.");
      let enrichDeps: EnrichDeps | undefined;
      const enrichment = await extractResearchSourceEnrichment({ content, reprocess }, {
        complete: async (system, user, opts) => {
          enrichDeps ??= this.buildEnrichDeps(await this.deps.router().utilitySelection(), lifecycleGeneration);
          return enrichDeps.complete(system, user, opts);
        },
      });
      if (!enrichment || !enrichDeps) {
        this.deps.activity().finish(activityId, { completed: 1, total: 1, succeeded: 1, details: [{ label: file.path, message: "Nothing new to enrich", state: "success" }] });
        return { status: "skipped", reason: `${file.basename} has nothing new to enrich.` };
      }
      const target = this.deps.enrichApp.vault.getAbstractFileByPath(file.path);
      if (!(target instanceof TFile)) throw new Error(`note not found: ${file.path}`);
      this.deps.assertUtilityLifecycleActive(lifecycleGeneration);
      await applySourceFrontmatter(this.deps.enrichApp, target, {
        summary: enrichment.summary,
        ...(enrichment.key_claims ? { key_claims: enrichment.key_claims } : {}),
        ...(enrichment.topics ? { topics: enrichment.topics } : {}),
        tags: [...this.deps.settings().sourceBaseTags, ...this.resolveTopics(enrichment.topics ?? [])],
        enriched_by: enrichDeps.enrichedBy,
        [ENRICHED_AT_KEY]: enrichDeps.now(),
      }, (_frontmatter, current) => {
        this.deps.assertUtilityLifecycleActive(lifecycleGeneration);
        if (current !== original) throw new Error("Research source changed during enrichment. Retry with the current note.");
      });
      this.deps.assertUtilityLifecycleActive(lifecycleGeneration);
      this.markEnrichRecentlyWritten(file.path, lifecycleGeneration);
      this.deps.activity().finish(activityId, {
        completed: 1,
        total: 1,
        succeeded: 1,
        details: [{ label: file.path, message: "Added summary, key claims, and topics", state: "success" }],
      });
      return { status: "enriched" };
    } catch (e) {
      if (!this.deps.isUtilityLifecycleActive(lifecycleGeneration)) {
        return { status: "failed", error: e instanceof Error ? e : new Error(String(e)) };
      }
      if (!(e instanceof UtilityUnavailableError)) console.warn("[companion] research source enrichment failed", e);
      const detail = sourceActivityDetail(e instanceof Error ? e.message : String(e));
      this.deps.activity().fail(activityId, {
        completed: 1,
        total: 1,
        failed: 1,
        technicalDetails: detail,
        details: [{ label: file.path, message: detail, state: "error" }],
        recovery: e instanceof SourcePropertiesError
          ? [{ id: "review-inbox-failures", label: "Review failed notes", kind: "retry" }]
          : [{ id: "utility-settings", label: "Open utility settings", kind: "settings" }],
      });
      return { status: "failed", error: e instanceof Error ? e : new Error(String(e)) };
    }
  }

  private async performEnrichFile(file: FileRef, notify = true, trigger: "manual" | "automatic" = "manual", via?: EnrichVia): Promise<EnrichRunOutcome> {
    const sizeFailure = this.mobileSourceSizeFailure(file);
    if (sizeFailure) return sizeFailure;
    const content = via?.original ?? (file.extension === "md" ? await this.deps.vault.cachedRead(file.path) : "");
    if (!shouldEnrich({ path: file.path, ext: file.extension, content, inboxFolder: this.deps.settings().sourceInboxFolder, recentlyWritten: this.enrichRecentlyWritten })) {
      return { status: "skipped", reason: `${file.basename} is not eligible for source enrichment.` };
    }
    if (isEmptySource(file, file.extension === "md" ? content : undefined)) return { status: "skipped", reason: `${file.basename} is empty.` };
    const csv = file.extension === "csv" ? await this.deps.vault.cachedRead(file.path).catch(() => undefined) : undefined;
    if (csv !== undefined && await this.csvAlreadyEnriched(file.path, csv)) {
      return { status: "skipped", reason: `${file.basename} is already enriched.` };
    }
    if (trigger === "automatic") {
      if (!this.deps.settings().sourceEnrichOnCreate || this.deps.settings().sourceCaptureConsent === "deny") {
        return { status: "skipped", reason: "Automatic source enrichment is set to manual only." };
      }
      if (this.deps.settings().sourceCaptureConsent !== "allow" && !(await this.askSourceCaptureConsent())) {
        return { status: "skipped", reason: "Automatic source enrichment was not approved." };
      }
    }
    return this.performEnrich(file, notify, file.extension === "md" ? content : csv, via);
  }

  private async csvAlreadyEnriched(path: string, content: string): Promise<boolean> {
    const sidecar = await findSourceSidecar(this.deps.enrichApp, path);
    return sidecar?.fingerprint === fnv1aFingerprint(content);
  }

  mobileSourceSizeFailure(file: FileRef): Extract<EnrichRunOutcome, { status: "failed" }> | null {
    if (!this.deps.isMobile || file.stat.size <= this.deps.mobileSourceNoteMaxBytes) return null;
    return {
      status: "failed",
      error: new Error(
        `${file.basename} exceeds the 5 MiB mobile enrichment limit. Reduce the clip before enriching it.`,
      ),
    };
  }

  private async askSourceCaptureConsent(): Promise<boolean> {
    if (this.deps.settings().sourceCaptureConsent === "allow") return true;
    if (this.deps.settings().sourceCaptureConsent === "deny" || this.deps.utilityLifecycleEnded()) return false;
    if (this.sourceCaptureConsentInFlight) return this.sourceCaptureConsentInFlight;
    const lifecycleGeneration = this.deps.utilityLifecycleGeneration();
    const consent = new Promise<boolean>((resolve, reject) => {
      const modal = this.deps.openChoiceModal({
        title: "Enrich clips automatically?",
        message:
          `Source capture can type each new file in ${this.deps.settings().sourceInboxFolder}/ into a schema-validated source note. ` +
          "This sends the file's content to your utility model (Claude, unless you enable the local model in settings). " +
          "A clip that arrives empty is first read from its source page.",
        buttons: [
          { label: "Enrich automatically", value: "allow", cta: true },
          { label: "Manual only", value: "deny" },
        ],
        fallback: "deny",
        onChoice: (c) => {
          this.sourceCaptureConsentModal = null;
          if (!this.deps.isUtilityLifecycleActive(lifecycleGeneration)) { resolve(false); return; }
          const previousConsent = this.deps.settings().sourceCaptureConsent;
          const previousAutoEnrich = this.deps.settings().sourceEnrichOnCreate;
          this.deps.settings().sourceCaptureConsent = c;
          if (c === "deny") this.deps.settings().sourceEnrichOnCreate = false;
          void this.deps.saveSettings().then(
            () => resolve(this.deps.isUtilityLifecycleActive(lifecycleGeneration) && c === "allow"),
            (error: unknown) => {
              this.deps.settings().sourceCaptureConsent = previousConsent;
              this.deps.settings().sourceEnrichOnCreate = previousAutoEnrich;
              reject(error instanceof Error ? error : new Error(String(error)));
            },
          );
        },
      });
      this.sourceCaptureConsentModal = modal;
    });
    this.sourceCaptureConsentInFlight = consent;
    void consent.then(
      () => { if (this.sourceCaptureConsentInFlight === consent) this.sourceCaptureConsentInFlight = null; },
      () => { if (this.sourceCaptureConsentInFlight === consent) this.sourceCaptureConsentInFlight = null; },
    );
    return consent;
  }

  /** Enrich one file on request; an already enriched note or an empty file is skipped without a model call. */
  runEnrich(file: FileRef, notify = true, reprocess = false): Promise<EnrichRunOutcome> {
    const generation = this.deps.utilityLifecycleGeneration();
    const coordinator = this._coordinator ??= new KeyedSerialQueue<string, EnrichRunOutcome>();
    return coordinator.run(file.path, async () => {
      if (!this.deps.isUtilityLifecycleActive(generation)) {
        return { status: "failed", error: new Error("Companion unloaded before source enrichment started; no content was sent.") };
      }
      const sizeFailure = this.mobileSourceSizeFailure(file);
      if (sizeFailure) return sizeFailure;
      // A failed read falls through so the enrichment run reports it on its activity.
      const content = file.extension === "md" || file.extension === "csv"
        ? await this.deps.vault.cachedRead(file.path).catch(() => undefined)
        : undefined;
      const managed = file.extension === "md" && content !== undefined && managedNoteType(content);
      if (managed === "research-source") return this.performEnrichResearchSource(file, generation, reprocess);
      if (managed) {
        const reason = "Research records cannot be enriched as clippings.";
        if (notify) this.deps.notice(reason);
        return { status: "skipped", reason };
      }
      const alreadyEnriched = !reprocess && content !== undefined
        && (file.extension === "csv" ? await this.csvAlreadyEnriched(file.path, content) : isSourceEnriched(content));
      const skip = alreadyEnriched
        ? `${file.basename} is already enriched.`
        : isEmptySource(file, content) ? `${file.basename} is empty.` : undefined;
      if (skip) {
        if (notify) this.deps.notice(skip);
        return { status: "skipped", reason: skip };
      }
      return this.performEnrich(file, notify, content);
    });
  }

  private async performEnrich(file: FileRef, notify = true, prefetchedContent?: string, via?: EnrichVia): Promise<EnrichRunOutcome> {
    const sizeFailure = this.mobileSourceSizeFailure(file);
    if (sizeFailure) return sizeFailure;
    let selection: ProviderSelection | undefined;
    const lifecycleGeneration = this.deps.utilityLifecycleGeneration();
    const activityId = notify
      ? this.deps.activity().start({
          id: `source-enrichment:${file.path}`,
          kind: "source-enrichment",
          title: `Enriching ${file.basename}`,
          total: 1,
        })
      : undefined;
    try {
      const original = prefetchedContent ?? await this.deps.vault.cachedRead(file.path);
      const raw = file.extension === "md" ? prepareSourceMarkdown(original).content : original;
      this.deps.enrichDiagnostics().log("item-start", { path: file.path, bytes: raw.length });
      const capture =
        file.extension === "md"
          ? { kind: "markdown" as const, path: file.path, basename: file.basename, content: raw, url: parseClipUrl(raw) }
          : { kind: "datafile" as const, path: file.path, basename: file.basename, ext: file.extension, content: raw };
      selection = via?.selection ?? await this.deps.router().utilitySelection();
      const enrichDeps = this.buildEnrichDeps(selection, lifecycleGeneration, via?.answer);
      if (via) {
        enrichDeps.inspectInputs = via.inspectInputs;
        enrichDeps.assertOriginal = (current) => {
          if (current !== via.original) throw new Error(BATCH_NOTE_CHANGED);
        };
      }
      const res = await enrichCapture(enrichDeps, capture);
      this.deps.enrichDiagnostics().log("write-done", { path: res.file.path });
      this.deps.assertUtilityLifecycleActive(lifecycleGeneration);
      this.markEnrichRecentlyWritten(res.file.path, lifecycleGeneration);
      if (activityId) {
        const detail = res.captionsUnavailable
          ? "Typed as video. Transcript summary unavailable."
          : res.readFromPage ? `Typed as ${res.type}, read from its page` : `Typed as ${res.type}`;
        this.deps.activity().finish(activityId, {
          completed: 1,
          total: 1,
          succeeded: 1,
          details: [{ label: res.file.path, message: detail, state: "success" }],
        });
      }
      return { status: "enriched" };
    } catch (e) {
      if (e instanceof FirstRequest) throw e;
      if (!this.deps.isUtilityLifecycleActive(lifecycleGeneration)) {
        return { status: "failed", error: e instanceof Error ? e : new Error(String(e)) };
      }
      if (!(e instanceof UtilityUnavailableError)) console.warn("[companion] source enrichment failed", e);
      const message = e instanceof Error ? e.message : String(e);
      // A page-read failure is not the model's: provider hints would misattribute it.
      const detail = e instanceof UtilityUnavailableError || e instanceof ClipPageError
        ? message
        : selection
          ? errorHint(message, selection.provider.id, selection.endpoint) ?? message
          : message;
      if (activityId) {
        const safeDetail = sourceActivityDetail(detail);
        this.deps.activity().fail(activityId, {
          completed: 1,
          total: 1,
          failed: 1,
          technicalDetails: safeDetail,
          details: [{ label: file.path, message: safeDetail, state: "error" }],
          recovery: [
            { id: "review-inbox-failures", label: "Open Source Inbox", kind: "retry" },
            ...(e instanceof SourcePropertiesError ? [] : [{ id: "utility-settings", label: "Open utility settings", kind: "settings" }]),
          ],
        });
      }
      return { status: "failed", error: e instanceof Error ? e : new Error(String(e)) };
    }
  }

  markEnrichRecentlyWritten(path: string, lifecycleGeneration = this.deps.utilityLifecycleGeneration()): void {
    if (!this.deps.isUtilityLifecycleActive(lifecycleGeneration)) return;
    this.enrichRecentlyWritten.add(path);
    const previous = this.enrichRecentlyWrittenExpiryTimers.get(path);
    if (previous !== undefined) window.clearTimeout(previous);
    const timer = window.setTimeout(() => {
      this.enrichRecentlyWrittenExpiryTimers.delete(path);
      this.enrichRecentlyWritten.delete(path);
    }, 5000);
    this.enrichRecentlyWrittenExpiryTimers.set(path, timer);
  }

  private resolveTopics(topics: string[]): string[] {
    return topics.length === 0 ? [] : this.deps.resolveTags(topics);
  }

  buildEnrichDeps(
    selection: ProviderSelection,
    lifecycleGeneration = this.deps.utilityLifecycleGeneration(),
    answer?: EnrichVia["answer"],
  ): EnrichDeps {
    const router = this.deps.router();
    return {
      app: this.deps.enrichApp,
      complete: async (system, user, opts) => {
        this.deps.assertUtilityLifecycleActive(lifecycleGeneration);
        const input: BufferedCompletionInput = {
          system,
          user,
          ...(opts?.maxTokens !== undefined ? { maxTokens: opts.maxTokens } : {}),
          ...(opts?.responseSchema ? { responseFormat: "json" as const, responseSchema: opts.responseSchema } : {}),
          ...(opts?.disableThinking ? { thinking: { type: "disabled" as const } } : {}),
        };
        const text = answer ? await answer(input) : (await router.completeResolved(selection, input)).text;
        this.deps.enrichDiagnostics().log("response-received", { chars: text.length });
        return text;
      },
      overrides: this.deps.settings().sourceSchemaOverrides,
      baseTags: this.deps.settings().sourceBaseTags,
      resolveTags: this.deps.resolveTags,
      enrichedBy: selection.provider.id === "anthropic" ? "claude" : "local",
      now: () => new Date().toISOString(),
      assertActive: () => this.deps.assertUtilityLifecycleActive(lifecycleGeneration),
      captureWeb: this.deps.captureWeb,
      fetchTranscript: this.deps.fetchTranscript,
    };
  }
}
