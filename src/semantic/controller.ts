import { SemanticIndexer, SemanticEmbeddingError, type IndexFile } from "./indexer";
import { extractPdfPages, PdfExtractionLimitError } from "./pdf";
import type { PersistedIndex } from "./store";
import { OllamaEmbedder, embedderId, type Embedder } from "./embedder";
import { builtinModelById } from "./transformers/model";
import { clearCachedModel, hasCachedModel } from "./transformers/cache";
import { TransformersEmbedder, type WorkerLike } from "./transformers/embedder";
import { createEmbedWorker } from "./transformers/workerSource";
import { classifyEmbeddingFailure, NO_EMBEDDING_MODEL, type EmbeddingRecovery } from "./recovery";
import type { PluginSettings } from "../types";
import type { ProviderRouter } from "../providers/router";
import type { ActivityStore } from "../activity/store";
import type { EnrichDiagnostics } from "../sources/enrichDiagnostics";
import type { SemanticIndexProgress } from "./progress";

/** Delete and rename events within this window share one index save. */
const INDEX_SAVE_DELAY_MS = 2000;
/** Largest index a phone reads or writes. */
const MOBILE_INDEX_BUDGET_BYTES = 8 * 1024 * 1024;

export interface SemanticControllerDeps {
  settings: () => PluginSettings;
  saveSettings: () => Promise<void>;
  manifestDir: string;
  manifestId: string;
  activity: () => ActivityStore;
  enrichDiagnostics: () => EnrichDiagnostics;
  router: () => ProviderRouter;
  isMobile: boolean;
  deviceChatBusy?: () => boolean;
  vault: {
    adapterSize?: (path: string) => Promise<number | undefined>;
    adapterExists: (path: string) => Promise<boolean>;
    adapterRead: (path: string) => Promise<string>;
    adapterWrite: (path: string, data: string) => Promise<void>;
    getMarkdownFiles: () => IndexFile[];
    getPdfFiles: () => IndexFile[];
    getAbstractFileByPath: (path: string) => { path: string; stat: { mtime: number; size: number } } | null;
    cachedRead: (path: string) => Promise<string>;
    readBinary: (path: string) => Promise<ArrayBuffer>;
  };
  notice: (message: string, timeout?: number) => { hide: () => void };
  openChoiceModal: <T extends string>(opts: {
    title: string;
    message: string;
    buttons: Array<{ label: string; value: T; cta?: boolean }>;
    fallback: T;
    onChoice: (c: T) => void;
  }) => void;
  mobileSourceNoteMaxBytes: number;
  mobilePdfMaxBytes: number;
}

function utf8Size(text: string): number {
  let size = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) size++;
    else if (code < 0x800) size += 2;
    else if (code >= 0xd800 && code <= 0xdbff && text.charCodeAt(i + 1) >= 0xdc00 && text.charCodeAt(i + 1) <= 0xdfff) { size += 4; i++; }
    else size += 3;
  }
  return size;
}

export class SemanticController {
  private _indexer: SemanticIndexer | null = null;
  private indexerModel: string | null = null;
  private _builtinEmbedder: TransformersEmbedder | null = null;
  private _builtinModelCached = false;
  private reindexPausedNotified = false;
  private reindexTimer: number | null = null;
  private saveTimer: number | null = null;
  private reindexQueue = new Set<string>();
  private reindexSuspended = 0;
  private indexAbort = new AbortController();
  private destroyed = false;
  private mobileInferenceEnabled = false;
  private inferencePaused = false;
  private rebuildRun: { modelId: string; promise: Promise<void> } | null = null;
  private rebuildProgress: SemanticIndexProgress | null = null;
  private progressListeners = new Set<(progress: SemanticIndexProgress | null) => void>();

  constructor(private deps: SemanticControllerDeps) {}

  destroy(): void {
    this.destroyed = true;
    this.flushPendingSave();
    this.indexAbort.abort();
    this._builtinEmbedder?.terminate();
    this._builtinEmbedder = null;
    if (this.reindexTimer !== null) window.clearTimeout(this.reindexTimer);
    if (this.rebuildProgress?.state === "running") {
      this.publishBuildProgress({ ...this.rebuildProgress, state: "cancelled", finishedAt: Date.now() });
    }
    this.progressListeners.clear();
  }

  /** Writes a delete/rename save still waiting on its timer, before the indexer's signal aborts. */
  private flushPendingSave(): void {
    if (this.saveTimer !== null) window.clearTimeout(this.saveTimer);
    this.saveTimer = null;
    this._indexer?.flushDeferredSave();
  }

  /** A phone keeps its own index file, so an index another device syncs into the plugin folder is never overwritten. */
  private indexPath(): string {
    return `${this.indexDir()}/${this.deps.isMobile ? "semantic-index-mobile.json" : "semantic-index.json"}`;
  }

  private indexDir(): string {
    return this.deps.manifestDir ?? `.obsidian/plugins/${this.deps.manifestId}`;
  }

  /**
   * The index a phone reads: its own file, else a shared one from another device; either only within the
   * mobile memory budget. Null starts an empty index that the next build fills and saves to the phone's file.
   */
  private async mobileIndexSource(own: string): Promise<string | null> {
    const shared = `${this.indexDir()}/semantic-index.json`;
    const source = (await this.deps.vault.adapterExists(own)) ? own : (await this.deps.vault.adapterExists(shared)) ? shared : null;
    if (!source) return null;
    const size = await this.deps.vault.adapterSize?.(source);
    if (size !== undefined && size <= MOBILE_INDEX_BUDGET_BYTES) return source;
    console.debug("Claude Companion: semantic index over the mobile memory budget; starting an empty index", source, size);
    return null;
  }

  /** The Ollama and custom engines have no model of their own: nothing is embedded until one is chosen. */
  private awaitsEmbeddingModel(): boolean {
    const s = this.deps.settings();
    if (s.embeddingEngine === "builtin") return false;
    return !(s.embeddingEngine === "ollama" ? s.embeddingModel : s.openaiCompatEmbeddingModel).trim();
  }

  indexer(): SemanticIndexer | null {
    const s = this.deps.settings();
    if (!s.semanticEnabled || this.destroyed || this.awaitsEmbeddingModel()) return null;
    const model = embedderId(s.embeddingEngine, s.embeddingModel, s.builtinEmbeddingModel, s.openaiCompatEmbeddingModel);
    if (this._indexer && this.indexerModel === model) return this._indexer;

    const path = this.indexPath();
    const embedder: Embedder =
      s.embeddingEngine === "builtin"
        ? this.builtinEmbedder()
        : s.embeddingEngine === "custom"
          ? new OllamaEmbedder(model, (_m, input) => this.deps.router().openaiCompat.embed(s.openaiCompatEmbeddingModel, input))
          : new OllamaEmbedder(s.embeddingModel, (m, input) => this.deps.router().ollama.embed(m, input));
    // Each persisted float32 vector occupies this many base64 bytes. The
    // complete file still has the byte guard below, including text/metadata.
    // A fixed 400-chunk cap rejected indexes that fit the mobile budget.
    const mobileChunkLimit = s.embeddingEngine === "builtin"
      ? Math.floor(MOBILE_INDEX_BUDGET_BYTES / (4 * Math.ceil(builtinModelById(s.builtinEmbeddingModel).dim * 4 / 3)))
      : 400;
    this._indexer = new SemanticIndexer({
      embeddingModel: model,
      signal: this.indexAbort.signal,
      ...(this.deps.isMobile ? {
        maxChunks: mobileChunkLimit,
        maxSerializedBytes: MOBILE_INDEX_BUDGET_BYTES,
        ...(s.embeddingEngine === "builtin" ? { embeddingDimensions: builtinModelById(s.builtinEmbeddingModel).dim } : {}),
      } : {}),
      listMarkdown: () => this.deps.vault.getMarkdownFiles(),
      read: async (p: string) => {
        const f = this.deps.vault.getAbstractFileByPath(p);
        return f ? this.deps.vault.cachedRead(p) : "";
      },
      ...(s.semanticIndexPdfs
        ? {
            listPdf: () => this.deps.vault.getPdfFiles(),
            readPdfPages: async (p: string) => {
              const f = this.deps.vault.getAbstractFileByPath(p);
              if (!f) return null;
              try {
                const { loadPdf } = await import("./pdfjs");
                return await extractPdfPages(loadPdf, await this.deps.vault.readBinary(p), this.deps.isMobile ? { maxPages: 200, maxTextChars: 256_000 } : {});
              } catch (e) {
                if (e instanceof PdfExtractionLimitError) throw e;
                console.debug("Claude Companion: skipping unreadable PDF", p, e);
                return null;
              }
            },
          }
        : {}),
      embed: async (input: string[]) => {
        if (!(await this.canEmbedWithoutDownload())) {
          throw new Error("Built-in embedding model not downloaded — download it in Companion settings.");
        }
        const prefix = s.embeddingEngine === "builtin" ? builtinModelById(s.builtinEmbeddingModel).documentPrefix : "";
        return this.runEmbedding(embedder, input.map((text) => prefix + text));
      },
      embedQuery: async (query: string) => {
        if (!(await this.canEmbedWithoutDownload())) throw new Error("Start semantic search from embedding settings on this device.");
        const prefix = s.embeddingEngine === "builtin" ? builtinModelById(s.builtinEmbeddingModel).queryPrefix : "";
        return this.runEmbedding(embedder, [prefix + query]);
      },
      // The in-process ONNX worker can exhaust memory when a long desktop note
      // sends every chunk in one inference, just as it can on mobile.
      ...(s.embeddingEngine === "builtin" ? { embedBatchSize: 1 } : {}),
      onPhase: (phase, fields) => this.deps.enrichDiagnostics().log(phase, fields),
      ...(this.deps.isMobile
        ? { maxInputBytes: (p: string) => p.toLowerCase().endsWith(".pdf") ? this.deps.mobilePdfMaxBytes : this.deps.mobileSourceNoteMaxBytes }
        : {}),
      load: async () => {
        const source = this.deps.isMobile ? await this.mobileIndexSource(path) : path;
        try {
          if (source && await this.deps.vault.adapterExists(source)) {
            return JSON.parse(await this.deps.vault.adapterRead(source)) as unknown;
          }
        } catch (e) {
          console.debug("Claude Companion: corrupt/missing semantic index, rebuilding", e);
        }
        return null;
      },
      deferSave: (run: () => void) => {
        if (this.saveTimer !== null) window.clearTimeout(this.saveTimer);
        this.saveTimer = window.setTimeout(() => {
          this.saveTimer = null;
          run();
        }, INDEX_SAVE_DELAY_MS);
      },
      save: async (data: PersistedIndex) => {
        this.deps.enrichDiagnostics().log("serialize-start", { notes: Object.keys(data.notes).length });
        const json = JSON.stringify(data);
        if (this.deps.isMobile && utf8Size(json) > MOBILE_INDEX_BUDGET_BYTES) {
          // Avoid allocating another whole encoded blob just to measure it.
          throw new Error("Semantic index exceeds the mobile persistence budget. Existing saved index was retained.");
        }
        this.deps.enrichDiagnostics().log("save-start", { bytes: json.length });
        await this.deps.vault.adapterWrite(path, json);
        this.deps.enrichDiagnostics().log("save-done", { bytes: json.length });
      },
    });
    this.indexerModel = model;
    return this._indexer;
  }

  async promptSemanticModelIfNeeded(): Promise<void> {
    const s = this.deps.settings();
    if (s.embeddingEngine !== "builtin") return;
    if (s.semanticModelPrompted) return;
    if (this.builtinEmbedder().backend() !== null) return;
    if (await this.builtinModelCached()) return;
    s.semanticModelPrompted = true;
    await this.deps.saveSettings();
    const model = builtinModelById(s.builtinEmbeddingModel);
    await new Promise<void>((resolve) => {
      this.deps.openChoiceModal<"download" | "skip">({
        title: "Set up semantic search",
        message:
          "Companion can index your vault on-device so vault search and related notes work by meaning, not just keywords. " +
          `This needs a one-time download (~${model.approxDownloadMB} MB from huggingface.co + ~23 MB ONNX runtime from cdn.jsdelivr.net; cached and fully offline afterwards). ` +
          "Until then, search stays keyword-only.",
        buttons: [
          { label: `Download (~${model.approxDownloadMB} MB)`, value: "download", cta: true },
          { label: "Not now", value: "skip" },
        ],
        fallback: "skip",
        onChoice: (c) => {
          if (c === "download") void this.downloadBuiltinModelAndIndex();
          resolve();
        },
      });
    });
  }

  async downloadBuiltinModelAndIndex(): Promise<void> {
    if (this.destroyed) return;
    this.mobileInferenceEnabled = true;
    this.inferencePaused = false;
    const model = builtinModelById(this.deps.settings().builtinEmbeddingModel);
    const activity = this.deps.activity();
    const activityId = activity.start({
      id: `embedding-download:${model.id}`,
      kind: "embedding-download",
      title: "Downloading embedding model",
      total: 100,
    });
    try {
      await this.builtinEmbedder().download((progress) => activity.update(activityId, {
        completed: progress.percent,
        total: 100,
        currentItem: progress.file,
      }));
      activity.finish(activityId, { completed: 100, succeeded: 1 });
      await this.rebuildSemanticIndex();
    } catch (error) {
      this.pauseInference();
      const recovery = this.embeddingRecovery(error);
      activity.fail(activityId, {
        failed: 1,
        technicalDetails: recovery.technicalDetails,
        recovery: recovery.actions,
        details: [{ label: model.hfRepo, message: recovery.message, state: "error" }],
      });
    }
  }

  private embeddingLabel(): string {
    const s = this.deps.settings();
    if (s.embeddingEngine === "builtin") {
      return `built-in (${builtinModelById(s.builtinEmbeddingModel).id.replace(/^builtin:/, "")})`;
    }
    if (s.embeddingEngine === "custom") {
      return `${s.openaiCompatEmbeddingModel || "custom endpoint"}`;
    }
    return s.embeddingModel;
  }

  invalidateIndexer(): void {
    this.flushPendingSave();
    this.indexAbort.abort();
    this.indexAbort = new AbortController();
    this._indexer = null;
    this.indexerModel = null;
  }

  async semanticSearch(query: string, k: number, accept?: (path: string) => boolean): Promise<{ path: string; text: string }[]> {
    const ix = this.indexer();
    if (!ix) return [];
    if (!(await this.canEmbedWithoutDownload())) return [];
    try {
      const hits = await ix.search(query, k, accept);
      return hits.map((h) => ({ path: h.path, text: h.text }));
    } catch (e) {
      console.debug("Claude Companion: semantic search failed, falling back to keyword-only", e);
      return [];
    }
  }

  async relatedNotes(path: string, k: number, accept?: (path: string) => boolean): Promise<{ path: string; score: number }[]> {
    const ix = this.indexer();
    if (!ix) return [];
    const hits = await ix.related(path, k, accept);
    return hits.map((h) => ({ path: h.path, score: h.score }));
  }

  /** Tool and Bases-view neighbours; never starts an embedding-model download. */
  async relatedForTools(path: string, k: number, accept?: (path: string) => boolean): Promise<{ path: string; score: number }[]> {
    if (!(await this.canEmbedWithoutDownload())) return [];
    return this.relatedNotes(path, k, accept);
  }

  buildProgress(): SemanticIndexProgress | null {
    return this.rebuildProgress ? { ...this.rebuildProgress } : null;
  }

  subscribeBuildProgress(listener: (progress: SemanticIndexProgress | null) => void): () => void {
    if (!this.destroyed) this.progressListeners.add(listener);
    listener(this.buildProgress());
    return () => this.progressListeners.delete(listener);
  }

  private publishBuildProgress(progress: SemanticIndexProgress): void {
    this.rebuildProgress = { ...progress };
    for (const listener of this.progressListeners) {
      try { listener(this.buildProgress()); }
      catch (error) { console.debug("Claude Companion: index progress display failed", error); }
    }
  }

  rebuildSemanticIndex(): Promise<void> {
    if (this.destroyed) return Promise.resolve();
    const s = this.deps.settings();
    const modelId = embedderId(s.embeddingEngine, s.embeddingModel, s.builtinEmbeddingModel, s.openaiCompatEmbeddingModel);
    if (this.rebuildRun?.modelId === modelId) return this.rebuildRun.promise;
    const run = { modelId, promise: Promise.resolve() };
    run.promise = Promise.resolve().then(() => this.performRebuild(run)).finally(() => {
      if (this.rebuildRun !== run) return;
      if (this.rebuildProgress?.state === "running") {
        const outcome = this.deps.activity().snapshot().records.find((record) => record.id === `semantic-index:${modelId}`);
        this.publishBuildProgress({ ...this.rebuildProgress,
          state: this.destroyed ? "cancelled" : outcome?.state === "succeeded" ? "succeeded" : "failed", finishedAt: Date.now() });
      }
      this.rebuildRun = null;
    });
    this.rebuildRun = run;
    return run.promise;
  }

  private async performRebuild(run: { modelId: string; promise: Promise<void> }): Promise<void> {
    if (this.destroyed) return;
    this.publishBuildProgress({ state: "running", phase: "preparing", startedAt: Date.now(),
      filesCompleted: 0, totalFiles: 0, chunksEmbedded: 0, completedFileChunks: 0,
      currentFileChunksCompleted: 0, currentFileChunksTotal: 0 });
    this.mobileInferenceEnabled = true;
    this.inferencePaused = false;
    const s = this.deps.settings();
    const modelId = embedderId(s.embeddingEngine, s.embeddingModel, s.builtinEmbeddingModel, s.openaiCompatEmbeddingModel);
    const activity = this.deps.activity();
    const activityId = activity.start({
      id: `semantic-index:${modelId}`,
      kind: "semantic-index",
      title: "Building semantic index",
    });
    if (!s.semanticEnabled) {
      activity.fail(activityId, {
        failed: 1,
        details: [{ label: "Semantic search", message: "Semantic search is turned off.", state: "error" }],
        recovery: [{ id: "embedding-settings", label: "Open embedding settings", kind: "settings" }],
      });
      return;
    }
    const connected = s.embeddingEngine !== "ollama" || this.deps.router().ollama.hasCredentials();
    if (!connected || this.awaitsEmbeddingModel()) {
      const recovery = this.embeddingRecovery(new Error(connected ? NO_EMBEDDING_MODEL : "Ollama connection unavailable"));
      activity.fail(activityId, {
        failed: 1,
        technicalDetails: recovery.technicalDetails,
        recovery: recovery.actions,
        details: [{ label: s.embeddingEngine === "ollama" ? "Ollama" : "Custom endpoint", message: recovery.message, state: "error" }],
      });
      return;
    }
    if (s.embeddingEngine !== "ollama" && !(await this.canEmbedWithoutDownload())) {
      const recovery = this.embeddingRecovery(new Error("Built-in embedding model not downloaded"));
      activity.fail(activityId, {
        failed: 1,
        technicalDetails: recovery.technicalDetails,
        recovery: recovery.actions,
        details: [{ label: "Built-in model", message: recovery.message, state: "error" }],
      });
      return;
    }
    const ix = this.indexer();
    if (!ix) return;
    let completed = 0;
    let total: number | undefined;
    try {
      const res = await ix.build({
        force: true,
        onDetailedProgress: (progress) => {
          if (!this.destroyed && this.rebuildRun === run && this.rebuildProgress) {
            this.publishBuildProgress({ ...this.rebuildProgress, ...progress });
          }
        },
        onProgress: (done, nextTotal) => {
          completed = done;
          total = nextTotal;
          activity.update(activityId, { completed: done, total: nextTotal });
        },
      });
      const summary = `${res.indexed} embedded, ${res.skipped} skipped, ${res.removed} pruned`;
      if (res.aborted) this.pauseInference();
      if (res.failureCount > 0) {
        const recovery = this.embeddingRecovery(new Error(res.failures[0]?.message ?? "Embedding failed"));
        activity.fail(activityId, {
          completed: total ?? completed,
          ...(total === undefined ? {} : { total }),
          succeeded: res.indexed,
          failed: res.failureCount,
          details: res.failures.map(({ path, message }) => ({ path, message })).map(({ path, message }) => ({ label: path, message: classifyEmbeddingFailure(new Error(message), {
            engine: s.embeddingEngine,
            isMobile: this.deps.isMobile,
            ...(s.embeddingEngine === "ollama" ? { endpoint: s.ollamaHost } : s.embeddingEngine === "custom" ? { endpoint: s.openaiCompatHost } : {}),
          }).technicalDetails, state: "error" as const })),
          technicalDetails: recovery.technicalDetails,
          recovery: recovery.actions,
        });
      } else {
        activity.finish(activityId, {
          completed: total ?? completed,
          ...(total === undefined ? {} : { total }),
          succeeded: res.indexed,
          details: [{ label: "Index ready", message: summary, state: "success" }],
        });
        // A fresh, complete index resolves failures from earlier models and
        // catch-up attempts. Do not leave their warning as the status headline.
        for (const record of activity.snapshot().records) {
          if (record.id !== activityId && record.kind === "semantic-index" && record.state === "needs-attention") {
            activity.dismiss(record.id);
          }
        }
      }
    } catch (error) {
      console.error("[Claude Companion] semantic index build failed", error);
      const recovery = this.embeddingRecovery(error);
      activity.fail(activityId, {
        failed: 1,
        technicalDetails: recovery.technicalDetails,
        recovery: recovery.actions,
        details: [{ label: this.embeddingLabel(), message: recovery.message, state: "error" }],
      });
    }
  }

  async showSemanticIndexStatus(): Promise<void> {
    const s = this.deps.settings();
    if (!s.semanticEnabled) {
      this.deps.notice("Semantic search is off — turn it on in Companion settings to index your vault.", 7000);
      return;
    }
    if (this.awaitsEmbeddingModel()) {
      this.deps.notice("Choose an embedding model in Companion settings to index your vault.", 7000);
      return;
    }
    const ix = this.indexer();
    if (!ix) {
      this.deps.notice("Semantic index is unavailable.", 6000);
      return;
    }
    try {
      let reach: string;
      let stats: { notes: number; chunks: number };
      if (s.embeddingEngine === "builtin") {
        stats = await ix.stats();
        const backend = this.builtinEmbedder().backend();
        reach = backend ? `model ready (${backend === "webgpu" ? "WebGPU" : "WASM"})` : "model not downloaded — download it in settings";
      } else {
        const { ollama, openaiCompat } = this.deps.router();
        const isCustom = s.embeddingEngine === "custom";
        const server = isCustom ? openaiCompat : ollama;
        const [st, { ok }] = await Promise.all([ix.stats(), server.test()]);
        stats = st;
        if (isCustom) {
          reach = ok ? "Custom endpoint model list request succeeded" : "Custom endpoint model list request failed";
        } else {
          reach = ok ? "Ollama reachable" : "Ollama unreachable — searches fall back to keyword";
        }
      }
      this.deps.notice(`Semantic index · ${stats.notes} notes, ${stats.chunks} chunks · "${this.embeddingLabel()}" · ${reach}`, 9000);
    } catch (e) {
      this.deps.notice(`Semantic index status unavailable: ${e instanceof Error ? e.message : String(e)}`, 8000);
    }
  }

  async renameNote(oldPath: string, newPath: string): Promise<void> {
    const ix = this.indexer();
    if (!ix) return;
    if (!(await ix.renameNote(oldPath, newPath))) this.queueReindex(newPath);
  }

  /** Startup pass for notes created, changed, or deleted while Obsidian was closed. Never downloads a model. */
  async catchUpIndex(): Promise<void> {
    // Every mobile launch starts without inference. Even cached weights plus a
    // synced index can exceed WebKit's memory budget before the UI is usable.
    if (this.deps.isMobile || this.destroyed) return;
    const s = this.deps.settings();
    if (!s.semanticEnabled) return;
    if (s.embeddingEngine === "ollama" ? !this.deps.router().ollama.hasCredentials() : !(await this.canEmbedWithoutDownload())) return;
    const ix = this.indexer();
    if (!ix) return;
    try {
      const res = await ix.build({});
      if (res.aborted) this.pauseInference();
      if (res.failureCount === 0) return;
      const recovery = this.embeddingRecovery(new Error(res.failures[0]?.message ?? "Embedding failed"));
      const activity = this.deps.activity();
      const activityId = activity.start({ id: "semantic-index:catch-up", kind: "semantic-index", title: "Semantic index needs attention" });
      activity.fail(activityId, {
        succeeded: res.indexed,
        failed: res.failureCount,
        technicalDetails: recovery.technicalDetails,
        recovery: recovery.actions,
        details: res.failures.map(({ path, message }) => ({ label: path, message, state: "error" as const })),
      });
    } catch (error) {
      console.error("[Claude Companion] semantic catch-up failed", error);
    }
  }

  queueReindex(path: string): void {
    if (this.destroyed || (this.deps.isMobile && !this.mobileInferenceEnabled)) return;
    if (!this.deps.settings().semanticEnabled) return;
    this.reindexQueue.add(path);
    if (this.reindexTimer !== null) window.clearTimeout(this.reindexTimer);
    this.reindexTimer = window.setTimeout(() => void this.flushReindex(), 1500);
  }

  suspendReindex(): () => void {
    this.reindexSuspended++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.reindexSuspended--;
      if (this.reindexSuspended === 0 && this.reindexQueue.size > 0) void this.flushReindex();
    };
  }

  private async flushReindex(): Promise<void> {
    if (this.reindexTimer !== null) { window.clearTimeout(this.reindexTimer); this.reindexTimer = null; }
    if (this.reindexSuspended > 0) return;
    const ix = this.indexer();
    if (!ix) {
      this.reindexQueue.clear();
      return;
    }
    if (!(await this.canEmbedWithoutDownload())) {
      if (!this.reindexPausedNotified) {
        this.reindexPausedNotified = true;
        this.deps.notice("Semantic reindex paused — download the built-in model in settings.");
      }
      return;
    }
    const paths = Array.from(this.reindexQueue);
    this.reindexQueue.clear();
    this.deps.enrichDiagnostics().log("reindex-flush-start", { n: paths.length });
    const entries = paths.flatMap((p) => {
      const f = this.deps.vault.getAbstractFileByPath(p);
      return f ? [{ path: p, mtime: f.stat.mtime, size: f.stat.size }] : [];
    });
    if (entries.length === 0) return;
    let failures: Array<{ path: string; error: unknown }>;
    try {
      failures = await ix.updateNotes(
        entries,
        this.deps.isMobile ? { yieldBetween: () => new Promise<void>((resolve) => window.setTimeout(resolve, 0)) } : {},
      );
    } catch (error) {
      this.deps.enrichDiagnostics().log("reindex-flush-rejected", { n: entries.length });
      failures = entries.map(({ path }) => ({ path, error }));
    }
    const activity = this.deps.activity();
    for (const { path: p, error } of failures) {
      if (error instanceof SemanticEmbeddingError) this.pauseInference();
      console.error(`[Claude Companion] semantic reindex failed for ${p}`, error);
      const recovery = this.embeddingRecovery(error);
      const activityId = activity.start({
        id: `semantic-index:incremental:${p}`,
        kind: "semantic-index",
        title: "Semantic index needs attention",
      });
      activity.fail(activityId, {
        failed: 1,
        technicalDetails: recovery.technicalDetails,
        recovery: recovery.actions,
        details: [{ label: p, message: recovery.message, state: "error" }],
      });
    }
  }

  builtinEmbedder(): TransformersEmbedder {
    const model = builtinModelById(this.deps.settings().builtinEmbeddingModel);
    if (this._builtinEmbedder && this._builtinEmbedder.id !== model.id) {
      this._builtinEmbedder.terminate();
      this._builtinEmbedder = null;
      this._builtinModelCached = false;
    }
    if (!this._builtinEmbedder) this._builtinEmbedder = new TransformersEmbedder(() => {
      if (this.deps.isMobile && this.deps.deviceChatBusy?.()) throw new Error("Stop on-device chat before loading an embedding model.");
      return createEmbedWorker() as unknown as WorkerLike;
    }, model, this.deps.isMobile ? "wasm" : "auto");
    return this._builtinEmbedder;
  }

  async builtinModelCached(): Promise<boolean> {
    if (this._builtinModelCached) return true;
    const repo = builtinModelById(this.deps.settings().builtinEmbeddingModel).hfRepo;
    if (await hasCachedModel(typeof caches !== "undefined" ? caches : undefined, repo)) this._builtinModelCached = true;
    return this._builtinModelCached;
  }

  async clearBuiltinModel(): Promise<number> {
    this._builtinEmbedder?.terminate();
    this._builtinEmbedder = null;
    const deleted = await clearCachedModel(typeof caches !== "undefined" ? caches : undefined);
    this._builtinModelCached = false;
    return deleted;
  }

  private async runEmbedding(embedder: Embedder, input: string[]): Promise<number[][]> {
    try { return await embedder.embed(input); }
    catch (error) {
      this.pauseInference();
      throw error;
    }
  }

  private pauseInference(): void {
    this.inferencePaused = true;
    this._builtinEmbedder?.terminate();
  }

  /** Mobile cannot keep the embedding model and chat model resident together.
   * Explicit Rebuild index resumes embeddings after local chat has finished. */
  pauseForDeviceChat(): void {
    this.invalidateIndexer();
    this.mobileInferenceEnabled = false;
    this.reindexQueue.clear();
    if (this.reindexTimer !== null) window.clearTimeout(this.reindexTimer);
    this.reindexTimer = null;
    this._builtinEmbedder?.terminate();
    this._builtinEmbedder = null;
  }

  async canEmbedWithoutDownload(): Promise<boolean> {
    if (this.destroyed || this.inferencePaused || (this.deps.isMobile && !this.mobileInferenceEnabled)) return false;
    if (this.deps.settings().embeddingEngine !== "builtin") return true;
    return this.builtinEmbedder().backend() !== null || (await this.builtinModelCached());
  }

  embeddingRecovery(error: unknown): EmbeddingRecovery {
    const s = this.deps.settings();
    const endpoint = s.embeddingEngine === "ollama"
      ? s.ollamaHost
      : s.embeddingEngine === "custom"
        ? s.openaiCompatHost
        : undefined;
    return classifyEmbeddingFailure(error, {
      engine: s.embeddingEngine,
      isMobile: this.deps.isMobile,
      ...(endpoint ? { endpoint } : {}),
    });
  }

  indexerHealth(): { embeddingHealth: string; indexHealth: string } {
    const s = this.deps.settings();
    return {
      embeddingHealth: this.inferencePaused ? "Paused after failure — rebuild index" : !s.semanticEnabled ? "Disabled" : this.awaitsEmbeddingModel() ? "Choose an embedding model" : this.deps.isMobile && !this.mobileInferenceEnabled ? "Paused — start in embedding settings" : s.embeddingEngine === "builtin" ? this._builtinEmbedder?.backend() ?? "Model not loaded" : "Endpoint configured",
      indexHealth: this._indexer ? "Check index status for counts" : "Not loaded yet",
    };
  }

  onSettingsChanged(): void {
    const s = this.deps.settings();
    const activeEmbedder = embedderId(s.embeddingEngine, s.embeddingModel, s.builtinEmbeddingModel, s.openaiCompatEmbeddingModel);
    if (this.indexerModel !== activeEmbedder || (!s.semanticEnabled && this._indexer)) {
      this.invalidateIndexer();
    }
    if ((!s.semanticEnabled || s.embeddingEngine !== "builtin") && this._builtinEmbedder) {
      this._builtinEmbedder.terminate();
      this._builtinEmbedder = null;
    }
    if (!s.semanticEnabled) {
      this.inferencePaused = false;
      this.indexAbort.abort();
      this.indexAbort = new AbortController();
      this.mobileInferenceEnabled = false;
      this.reindexQueue.clear();
      if (this.reindexTimer !== null) window.clearTimeout(this.reindexTimer);
      this.reindexTimer = null;
    }
  }
}
