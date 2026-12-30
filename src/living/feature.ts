// Living views for typed source notes: build a bound view note, open it, and
// keep it current. A view whose source changed shows so and rebuilds when it is
// displayed; a failed rebuild waits for Retry instead of trying again.

import { type App, TFile } from "obsidian";
import { CompanionNotice as Notice } from "../notice";
import { errorMessage } from "../records";
import { sourceUrlFromProperties } from "../sources/detect";
import { prepareSourceMarkdown, renderSourceMarkdown } from "../sources/sourceMarkdown";
import { completeJsonWithRepair } from "../providers/jsonRepair";
import type { ProviderSelection } from "../providers/router";
import { ensureVaultFolder, uniqueNotePath } from "../vault/vaultFiles";
import { ARGUMENT_MAP_SCHEMA, ARGUMENT_MAP_SYSTEM, argumentMapPrompt, parseArgumentMap, renderArgumentMap, type ArticleInput } from "./argumentMap";
import { analyzeVideo, CHAPTER_MAP_SCHEMA, renderChapterMap, videoFields, watchLinks, type VideoInput } from "./chapterMap";
import { parseCsv, renderDatasetExplorer } from "./datasetExplorer";
import { fingerprint } from "./fingerprint";
import { parseTranscript, youtubeId, type Transcript } from "./transcript";
import { KIND_LABEL, buildViewNote, defaultViewPath, livingKindFor, noteBody, readBinding, type LivingKind } from "./view";

export interface LivingSourcesDeps {
  app: App;
  /** Folder that holds the "Living views" folder (the artifact folder). */
  folder(): string;
  /** The model for argument and chapter maps; may ask for consent. */
  selection(): Promise<ProviderSelection>;
  /** Capture the current plugin session before starting asynchronous work. */
  lifecycleGuard?(): () => void;
  /** A YouTube video's transcript, fetched when the note holds none; absent where pages cannot be parsed. */
  transcript?(url: string): Promise<Transcript | null>;
  now?(): Date;
}

function videoSource(raw: string, cached: Record<string, unknown>) {
  const prepared = prepareSourceMarkdown(raw);
  const properties = "source" in prepared.properties || "url" in prepared.properties ? prepared.properties : cached;
  const url = sourceUrlFromProperties({ url: properties.url }) ?? sourceUrlFromProperties({ source: properties.source });
  return { prepared, body: noteBody(raw), url: url ?? null };
}

/** What a chapter map is built from: the video URL and any transcript the note holds. */
function videoKey(url: string | null, body: string): string {
  const transcript = parseTranscript(body);
  return `${url ?? ""}\n${transcript ? transcript.segments.map((s) => `${s.start} ${s.text}`).join("\n") : ""}`;
}

export class LivingSources {
  private readonly building = new Map<string, Promise<TFile>>();
  /** View path → the source fingerprint whose rebuild failed, so it is not retried on every render. */
  private readonly failed = new Map<string, { hash: string; message: string }>();

  constructor(private readonly deps: LivingSourcesDeps) {}

  private get app(): App {
    return this.deps.app;
  }

  /** The view a note gets, or null when it is not an article, a video, or a dataset with a CSV. */
  kindOf(file: TFile): LivingKind | null {
    if (file.extension !== "md") return null;
    return livingKindFor(this.app.metadataCache.getFileCache(file)?.frontmatter);
  }

  /** Open the source's view, building it first when it is missing or out of date. */
  async open(source: TFile): Promise<void> {
    const assertActive = this.deps.lifecycleGuard?.();
    const kind = this.kindOf(source);
    if (!kind) {
      new Notice("Living views are available for article notes, video notes, and dataset notes with a CSV.");
      return;
    }
    try {
      let view = this.viewFor(source, kind);
      const current = await this.sourceFingerprint(source, kind);
      const binding = view ? readBinding(await this.app.vault.read(view)) : null;
      if (!view || binding?.hash !== current) {
        if (kind !== "dataset-explorer") new Notice(`Building the ${KIND_LABEL[kind]} for ${source.basename}…`);
        view = await this.rebuild(source, kind, view, assertActive, current);
      }
      assertActive?.();
      await this.app.workspace.getLeaf(false).openFile(view, { state: { mode: "preview" } });
    } catch (error) {
      new Notice(`Couldn't build the living view: ${errorMessage(error)}`);
    }
  }

  /** Status row for a view note: its source, whether it is current, and Rebuild/Retry. */
  renderStatus(el: HTMLElement, viewPath: string): void {
    this.refresh(el.createDiv({ cls: "cc-living-status" }), viewPath);
  }

  /** Redraw a status row in place; the reading view keeps a block whose text did not change. */
  private refresh(row: HTMLElement, viewPath: string): void {
    row.empty();
    void this.fillStatus(row, viewPath).catch((error: unknown) => row.setText(`Couldn't check this living view: ${errorMessage(error)}`));
  }

  private async fillStatus(row: HTMLElement, viewPath: string): Promise<void> {
    const assertActive = this.deps.lifecycleGuard?.();
    const view = this.app.vault.getAbstractFileByPath(viewPath);
    if (!(view instanceof TFile)) return;
    const binding = readBinding(await this.app.vault.read(view));
    if (!binding) {
      row.setText("This note is missing its living view source.");
      return;
    }
    const source = this.app.metadataCache.getFirstLinkpathDest(binding.source, view.path);
    if (!source) {
      row.createSpan({ cls: "cc-living-state is-stale", text: `Source note not found: ${binding.source}` });
      return;
    }
    const link = row.createEl("a", { cls: "cc-living-source", text: source.basename, href: "#" });
    link.addEventListener("click", (event) => {
      event.preventDefault();
      void this.app.workspace.getLeaf(false).openFile(source);
    });
    const current = await this.sourceFingerprint(source, binding.kind);
    const state = row.createSpan({ cls: "cc-living-state" });
    const button = (label: string): void => {
      const b = row.createEl("button", { cls: "cc-living-action", text: label });
      b.addEventListener("click", () => {
        this.failed.delete(view.path);
        b.disabled = true;
        state.setText("Rebuilding…");
        void this.rebuild(source, binding.kind, view, assertActive).then(
          () => this.refresh(row, view.path),
          (error: unknown) => {
            state.setText(`Rebuild failed: ${errorMessage(error)}`);
            b.disabled = false;
          },
        );
      });
    };
    if (current === binding.hash) {
      const built = Date.parse(binding.generated);
      state.setText(`Up to date${Number.isNaN(built) ? "" : ` · built ${new Date(built).toLocaleString()}`}`);
      button("Rebuild");
      return;
    }
    state.addClass("is-stale");
    const failure = this.failed.get(view.path);
    if (failure?.hash === current) {
      state.setText(`Source changed · rebuild failed: ${failure.message}`);
      button("Retry");
      return;
    }
    state.setText("Source changed · rebuilding…");
    try {
      await this.rebuild(source, binding.kind, view, assertActive, current);
      this.refresh(row, view.path);
    } catch (error) {
      this.failed.set(view.path, { hash: current, message: errorMessage(error) });
      state.setText(`Source changed · rebuild failed: ${errorMessage(error)}`);
      button("Retry");
    }
  }

  /** The view note bound to this source and kind, wherever it was renamed to. */
  private viewFor(source: TFile, kind: LivingKind): TFile | null {
    const folder = defaultViewPath(this.deps.folder(), source.basename, kind).replace(/\/[^/]*$/, "/");
    for (const file of this.app.vault.getMarkdownFiles()) {
      if (!file.path.startsWith(folder)) continue;
      const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
      if (fm?.living_kind !== kind || typeof fm.living_source !== "string") continue;
      const link = /^\[\[([^\]|#]+)/.exec(fm.living_source)?.[1];
      if (link && this.app.metadataCache.getFirstLinkpathDest(link, file.path)?.path === source.path) return file;
    }
    return null;
  }

  /**
   * Build the view and write it; concurrent rebuilds of one source share a run. With `unlessHash`, a view
   * already bound to that source fingerprint is kept, so a staleness check that raced a finished rebuild costs no model call.
   */
  private rebuild(source: TFile, kind: LivingKind, existing: TFile | null, assertActive?: () => void, unlessHash?: string): Promise<TFile> {
    const key = `${source.path}\u0000${kind}`;
    const running = this.building.get(key);
    if (running) return running;
    const run = (async () => {
      if (existing && unlessHash !== undefined && readBinding(await this.app.vault.read(existing))?.hash === unlessHash) return existing;
      assertActive?.();
      const note = await this.build(source, kind, assertActive);
      assertActive?.();
      if (existing && this.app.vault.getAbstractFileByPath(existing.path) === existing) {
        await this.app.vault.modify(existing, note);
        this.failed.delete(existing.path);
        return existing;
      }
      const path = defaultViewPath(this.deps.folder(), source.basename, kind);
      const folder = path.slice(0, path.lastIndexOf("/"));
      await ensureVaultFolder(this.app, folder);
      const base = path.slice(folder.length + 1, -".md".length);
      const target = await uniqueNotePath(this.app, folder, base, "md");
      assertActive?.();
      return this.app.vault.create(target, note);
    })().finally(() => this.building.delete(key));
    this.building.set(key, run);
    return run;
  }

  /** The view note text for the source as it is now. */
  private async build(source: TFile, kind: LivingKind, assertActive?: () => void): Promise<string> {
    const fm = this.app.metadataCache.getFileCache(source)?.frontmatter ?? {};
    const title = typeof fm.title === "string" && fm.title.trim() ? fm.title.trim() : source.basename;
    const binding = { source: source.path.replace(/\.md$/, ""), kind, generated: (this.deps.now?.() ?? new Date()).toISOString() };
    if (kind === "argument-map") {
      const text = noteBody(await this.app.vault.read(source));
      const input: ArticleInput = {
        title,
        text,
        ...(typeof fm.summary === "string" ? { summary: fm.summary } : {}),
        ...(Array.isArray(fm.key_claims) ? { keyClaims: fm.key_claims.map(String) } : {}),
        ...(typeof fm.url === "string" ? { url: fm.url } : {}),
      };
      const complete = await this.mapCompletion(ARGUMENT_MAP_SCHEMA, 2500, assertActive);
      const map = await complete(ARGUMENT_MAP_SYSTEM, argumentMapPrompt(input), parseArgumentMap);
      return buildViewNote({ ...binding, title: `${title} — ${KIND_LABEL[kind]}`, hash: fingerprint(text), html: renderArgumentMap(map, input) });
    }
    if (kind === "chapter-map") {
      const original = await this.app.vault.read(source);
      const { prepared, body, url } = videoSource(original, fm);
      const id = url ? youtubeId(url) : null;
      assertActive?.();
      const transcript = parseTranscript(body) ?? (url && id && this.deps.transcript ? await this.deps.transcript(url) : null);
      if (!transcript) {
        throw new Error(id ? "The video has no transcript Companion can read" : "Add the video's transcript to the note or a YouTube url to its properties");
      }
      const input: VideoInput = {
        title,
        transcript,
        ...(typeof fm.channel === "string" ? { channel: fm.channel } : {}),
        ...(typeof fm.summary === "string" ? { summary: fm.summary } : {}),
        ...(url ? { url } : {}),
      };
      const complete = await this.mapCompletion(CHAPTER_MAP_SCHEMA, 3000, assertActive);
      const map = await analyzeVideo(input, complete);
      assertActive?.();
      await this.app.vault.process(source, current => {
        assertActive?.();
        if (current !== original) throw new Error("Video note changed during analysis. Retry with the current note.");
        for (const [key, value] of Object.entries(videoFields(map))) prepared.document.set(key, value);
        return renderSourceMarkdown(prepared);
      });
      return buildViewNote({
        ...binding,
        title: `${title} — ${KIND_LABEL[kind]}`,
        hash: fingerprint(videoKey(url, body)),
        html: renderChapterMap(map, input),
        after: watchLinks(map, id),
      });
    }
    const asset = this.assetOf(source);
    if (!asset) throw new Error(`The dataset's CSV is not in the vault: ${String(fm.asset)}`);
    const csv = await this.app.vault.read(asset);
    const table = parseCsv(csv);
    if (!table) throw new Error(`${asset.path} has no header row`);
    const html = renderDatasetExplorer(table, { title, asset: asset.path });
    return buildViewNote({ ...binding, title: `${title} — ${KIND_LABEL[kind]}`, hash: fingerprint(csv), html });
  }

  /** Resolve one model for the map, including all sections and repair calls. */
  private async mapCompletion(schema: Record<string, unknown>, maxTokens: number, assertActive?: () => void) {
    assertActive?.();
    const { provider, model } = await this.deps.selection();
    return async <T>(system: string, user: string, parse: (raw: string) => T): Promise<T> => {
      const { response } = await completeJsonWithRepair(provider, {
        system,
        messages: [{ role: "user", content: user }],
        model,
        maxTokens,
        temperature: 0,
        responseFormat: "json",
        responseSchema: schema,
        thinking: { type: "disabled" },
      }, parse, assertActive);
      return response;
    };
  }

  private assetOf(source: TFile): TFile | null {
    const asset: unknown = this.app.metadataCache.getFileCache(source)?.frontmatter?.asset;
    if (typeof asset !== "string" || !asset.trim()) return null;
    const direct = this.app.vault.getAbstractFileByPath(asset.trim());
    if (direct instanceof TFile) return direct;
    return this.app.metadataCache.getFirstLinkpathDest(asset.trim(), source.path);
  }

  /** What a view of this kind was built from: an article's body, a video's URL and transcript, a dataset's CSV. */
  private async sourceFingerprint(source: TFile, kind: LivingKind): Promise<string> {
    if (kind === "argument-map") return fingerprint(noteBody(await this.app.vault.read(source)));
    if (kind === "chapter-map") {
      const { url, body } = videoSource(await this.app.vault.read(source), this.app.metadataCache.getFileCache(source)?.frontmatter ?? {});
      return fingerprint(videoKey(url, body));
    }
    const asset = this.assetOf(source);
    if (!asset) throw new Error("The dataset's CSV is not in the vault");
    return fingerprint(await this.app.vault.read(asset));
  }
}
