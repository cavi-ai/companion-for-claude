import { App, TFile, normalizePath } from "obsidian";
import type { FieldType, FieldValue, RawCapture, SourceRecord, SourceType, SourceTypeSchema } from "./types";
import { clipNeedsPage, detectType, parseClipUrl } from "./detect";
import { isResearchType } from "../research/types";
import { getSchema, type SchemaOverrides } from "./registry";
import { parseCsvMeta } from "./csvMeta";
import { extractFields, type ExtractCompletionOpts } from "./extract";
import { sanitize } from "../memory/sanitize";
import { clampSummary } from "../text";
import { ASSET_FINGERPRINT_KEY, sourceFrontmatter, buildSidecarNote } from "./sourceNote";
import { applySourceFrontmatter, clipBylineRepairs, mergeSourceMarkdown, sourceProperties } from "./frontmatterMerge";
import { authorText, postAuthor, UNKNOWN_AUTHOR } from "./author";
import { sanitizeFileName } from "../artifacts/parse";
import { validateEnrichment, validateMergedSourceProvenance } from "./enrichmentQuality";
import { prepareSourceMarkdown } from "./sourceMarkdown";
import type { WebCapture, WebCaptureResult } from "../research/webCapture";
import { analyzeVideo, CHAPTER_MAP_SCHEMA, videoFields } from "../living/chapterMap";
import { parseTranscript, transcriptLines, youtubeId, type Transcript } from "../living/transcript";
import { fnv1aFingerprint, stableSerialize } from "../hashing";

export interface EnrichDeps {
  app: App;
  complete: (system: string, user: string, opts?: ExtractCompletionOpts) => Promise<string>;
  overrides?: SchemaOverrides | undefined;
  baseTags: string[];
  resolveTags?: ((tags: string[]) => string[]) | undefined;
  enrichedBy: "claude" | "local";
  now: () => string;
  /** Last-moment lifecycle gate: a completed model result may outlive the plugin. */
  assertActive?: () => void;
  /** Batch checks on the prepared inputs and on the note inside the atomic write. */
  inspectInputs?: (hash: string) => void;
  assertOriginal?: (current: string) => void;
  /** Reads the source page when the shared note contains no article text. */
  captureWeb?: WebCapture | undefined;
  fetchTranscript?: ((url: string) => Promise<Transcript | null>) | undefined;
}

export interface EnrichResult {
  file: TFile;
  type: SourceType;
  record: SourceRecord;
  /** Missing post text was read from the source page and filled into the clip. */
  readFromPage: boolean;
  captionsUnavailable?: boolean;
}

/** The source page of an empty clip could not be fetched; the note is left untouched for a retry. */
export class ClipPageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ClipPageError";
  }
}

/**
 * Read empty and URL-only shares from their source page before model work.
 * A failed read leaves the share available for retry.
 */
async function readClipPage(deps: EnrichDeps, capture: Extract<RawCapture, { kind: "markdown" }>): Promise<WebCaptureResult | undefined> {
  const url = capture.url ?? parseClipUrl(capture.content);
  if (!deps.captureWeb || !url || !clipNeedsPage(prepareSourceMarkdown(capture.content).body, url)) return undefined;
  try {
    const page = await deps.captureWeb(url);
    if (!page?.markdown.trim()) throw new Error("The page returned no readable content");
    return page;
  } catch (e) {
    let host = url;
    try { host = new URL(url).hostname; } catch { /* keep the raw URL */ }
    const reason = e instanceof Error ? e.message : String(e);
    throw new ClipPageError(`This clip has no article text and its page at ${host} could not be read (${reason}). Retry from the Source Inbox, or paste the page's text into the note.`);
  }
}

async function fetchCaptions(deps: EnrichDeps, url: string): Promise<Transcript | null> {
  deps.assertActive?.();
  try {
    return await deps.fetchTranscript?.(url) ?? null;
  } catch {
    return null;
  }
}

async function enrichVideo(deps: EnrichDeps, transcript: Transcript, title: string) {
  const opts: ExtractCompletionOpts = { maxTokens: 3000, responseSchema: CHAPTER_MAP_SCHEMA, disableThinking: true };
  const map = await analyzeVideo({ title, transcript }, async (system, prompt, parse) => {
    const parseSummary = (raw: string) => {
      const result = parse(raw);
      if (!result.summary) throw new Error("Add a summary of what the video covers");
      return result;
    };
    deps.assertActive?.();
    const first = await deps.complete(system, prompt, opts);
    try {
      return parseSummary(first);
    } catch (error) {
      const reason = error instanceof Error ? error.message : "Invalid response";
      deps.assertActive?.();
      return parseSummary(await deps.complete(system, `${prompt}\n\nCorrect the previous response: ${reason}.`, opts));
    }
  });
  return videoFields(map);
}

function csvPreview(text: string): string {
  return text.replace(/\r\n/g, "\n").split("\n").slice(0, 6).join("\n");
}

function ownsSidecar(properties: Record<string, unknown>, asset: string): boolean {
  return properties.source_enriched === true && properties.asset === asset;
}

export async function findSourceSidecar(app: App, asset: string): Promise<{ file: TFile; fingerprint: unknown } | undefined> {
  const parent = (path: string): string => path.slice(0, Math.max(0, path.lastIndexOf("/")));
  const dir = parent(asset);
  for (const file of app.vault.getMarkdownFiles()) {
    if (parent(file.path) !== dir && app.metadataCache.getFileCache(file)?.frontmatter?.asset !== asset) continue;
    try {
      const properties = sourceProperties(await app.vault.read(file));
      if (ownsSidecar(properties, asset)) return { file, fingerprint: properties[ASSET_FINGERPRINT_KEY] };
    } catch { /* Unrelated invalid YAML is not ours to repair. */ }
  }
  return undefined;
}

function sanitizeFields(fields: Record<string, FieldValue>): Record<string, FieldValue> {
  const out: Record<string, FieldValue> = {};
  for (const [k, v] of Object.entries(fields)) {
    if (typeof v === "string") out[k] = sanitize(v);
    else if (Array.isArray(v)) out[k] = v.map((x) => sanitize(x));
    else out[k] = v;
  }
  return out;
}

/**
 * Coerce compatible Web Clipper / Obsidian Properties representations
 * (e.g. `author: ["[[Jane Doe]]"]`, `authors: "Jane Doe"`, YAML `Date` values)
 * while leaving incompatible types and secret-bearing values untouched so
 * validation still rejects them.
 */
function coerceExistingFieldValue(type: FieldType, value: unknown): unknown {
  if (type === "string" && Array.isArray(value) && value.every((item) => item === null || item === undefined || typeof item === "string")) {
    const parts = value.map((item) => (typeof item === "string" ? item.trim() : "")).filter(Boolean);
    return parts.length > 0 ? parts.join(", ") : undefined;
  }
  if (type === "string[]") {
    if (typeof value === "string") {
      const parts = value.split(",").map((item) => item.trim()).filter(Boolean);
      return parts.length > 0 ? parts : undefined;
    }
    if (Array.isArray(value) && value.every((item) => item === null || item === undefined || typeof item === "string")) {
      const parts = value.map((item) => (typeof item === "string" ? item.trim() : "")).filter(Boolean);
      return parts.length > 0 ? parts : undefined;
    }
  }
  if (type === "date" && value instanceof Date && !Number.isNaN(value.getTime())) {
    return value.toISOString().slice(0, 10);
  }
  return value;
}

/** Rehydrate only source-owned values from the final atomic frontmatter merge. */
function mergedSourceRecord(
  frontmatter: Readonly<Record<string, unknown>>,
  schema: SourceTypeSchema,
  provenanceUrl: string | undefined,
  assetPath: string | undefined,
): SourceRecord {
  const fields: Record<string, unknown> = {};
  for (const field of schema.fields) {
    if (!Object.prototype.hasOwnProperty.call(frontmatter, field.key)) continue;
    const coerced = coerceExistingFieldValue(field.type, frontmatter[field.key]);
    if (coerced !== undefined) fields[field.key] = coerced;
  }
  return {
    type: frontmatter.type,
    fields,
    provenance: {
      url: provenanceUrl,
      assetPath,
      capturedAt: frontmatter.captured_at,
      schemaVersion: frontmatter.schema_version,
      enrichedBy: frontmatter.enriched_by,
    },
  } as unknown as SourceRecord;
}

/**
 * Model-sourced schema values the capture already carries in frontmatter
 * (e.g. stamped by a Companion-generated Web Clipper template). Only
 * type-compatible, non-empty values count — anything else is left to the model.
 */
export function prefilledFields(schema: SourceTypeSchema, frontmatter: Record<string, unknown> | undefined): Record<string, FieldValue> {
  const out: Record<string, FieldValue> = {};
  if (!frontmatter) return out;
  for (const field of schema.fields) {
    if (field.source !== "model") continue;
    const raw = frontmatter[field.key];
    if (raw === undefined || raw === null || raw === "") continue;
    const v = coerceExistingFieldValue(field.type, raw);
    if (v === undefined || v === null || v === "") continue;
    if (field.type === "string[]") {
      if (Array.isArray(v) && v.length > 0 && v.every((item): item is string => typeof item === "string")) out[field.key] = v;
    } else if (field.type === "number") {
      if (typeof v === "number" && Number.isFinite(v)) out[field.key] = v;
    } else if (typeof v === "string" && v.trim()) {
      out[field.key] = v.trim();
    }
  }
  return out;
}

/** Run a capture through the pipeline and write the typed result. */
export async function enrichCapture(deps: EnrichDeps, capture: RawCapture): Promise<EnrichResult> {
  const prepared = capture.kind === "markdown" ? prepareSourceMarkdown(capture.content) : undefined;
  if (isResearchType(prepared?.properties.type)) throw new Error("Research records cannot be enriched as clippings.");
  if (prepared) capture = { ...capture, content: prepared.content };
  const type = detectType(capture);
  const schema = getSchema(type, deps.overrides);

  const derived: Record<string, FieldValue> = {};
  const noteUrl = prepared && parseClipUrl(prepared);
  const url = capture.kind === "markdown" ? capture.url ?? noteUrl : undefined;
  const videoUrl = type === "video" && url && youtubeId(url) ? url : undefined;
  if (videoUrl) validateMergedSourceProvenance({ url: videoUrl });
  const noteTranscript = videoUrl && prepared ? parseTranscript(prepared.body) : null;
  const transcript = noteTranscript ?? (videoUrl ? await fetchCaptions(deps, videoUrl) : null);
  const captionsUnavailable = videoUrl !== undefined && transcript === null;
  const properties = prepared?.properties ?? {};
  const hasAuthor = prepared && schema.fields.some((f) => f.key === "author" && f.type === "string");
  if (hasAuthor) Object.assign(properties, clipBylineRepairs(properties, type === "video"));
  const prefilled = prefilledFields(schema, properties);
  const byline = authorText(properties.author) ?? authorText(properties.authors) ?? authorText(properties.byline);
  if (type === "video" && byline) prefilled.channel ??= byline;
  const needsPageMetadata = !prefilled.title || !prefilled.channel;
  const page = capture.kind === "markdown" && (!transcript || needsPageMetadata)
    ? await readClipPage(deps, capture).catch((error: unknown) => {
        if (error instanceof ClipPageError && (transcript || (captionsUnavailable && !needsPageMetadata))) return undefined;
        throw error;
      })
    : undefined;
  const pageBody = page?.markdown;
  let content = pageBody ? `${capture.content.trimEnd()}\n\n${pageBody}` : capture.content;
  if (capture.kind === "datafile" && capture.ext === "csv") {
    const meta = parseCsvMeta(capture.content);
    if (meta) {
      derived.columns = meta.columns;
      derived.rows = meta.rows;
    }
    content = csvPreview(capture.content);
  }

  // Values the clipper already stamped (title/author/site/published/…) are
  // trusted as-is: the model is only asked for what the page couldn't say.
  if (!prefilled.title && page?.title) Object.assign(prefilled, prefilledFields(schema, { title: page.title }));
  const account = postAuthor(url, prefilled.title, pageBody ?? prepared?.body);
  if (type === "article" && account) prefilled.site ??= "X";
  const author = byline ?? authorText(prefilled.channel) ?? account ?? authorText(page?.author);
  if (hasAuthor && author) prefilled.author = author;
  if (type === "video" && author) prefilled.channel ??= author;
  deps.inspectInputs?.(fnv1aFingerprint(stableSerialize({ schema, content, pageBody, transcript, prefilled, derived })));
  if (transcript) {
    const title = typeof prefilled.title === "string" ? prefilled.title : capture.basename;
    const video = await enrichVideo(deps, transcript, title);
    Object.assign(derived, video);
    prefilled.summary ??= clampSummary(video.transcript_summary);
    if (!pageBody && !noteTranscript && needsPageMetadata) {
      content = `${content.trimEnd()}\n\nTranscript excerpt:\n${transcriptLines(transcript, 2000)}`;
    }
  }
  deps.assertActive?.();
  const { fields } = await extractFields(schema, content, derived, { complete: deps.complete }, 2, prefilled);
  if (hasAuthor) {
    fields.author ??= authorText(fields.channel) ?? authorText(fields.authors) ?? UNKNOWN_AUTHOR;
  }
  const safeFields = sanitizeFields(fields);

  const record: SourceRecord = {
    type,
    fields: safeFields,
    provenance: {
      url,
      capturedAt: deps.now(),
      schemaVersion: schema.version,
      enrichedBy: deps.enrichedBy,
      assetPath: capture.kind === "datafile" ? capture.path : undefined,
      assetFingerprint: capture.kind === "datafile" && capture.ext === "csv" ? fnv1aFingerprint(capture.content) : undefined,
    },
  };
  validateEnrichment(record, schema, { captureBasename: capture.basename });

  if (capture.kind === "markdown") {
    const file = deps.app.vault.getAbstractFileByPath(capture.path);
    if (!(file instanceof TFile)) throw new Error(`note not found: ${capture.path}`);
    deps.assertActive?.();
    await applySourceFrontmatter(
      deps.app,
      file,
      sourceFrontmatter(record, deps.baseTags, deps.resolveTags),
      (frontmatter, current) => {
        deps.assertActive?.();
        deps.assertOriginal?.(current);
        const provenance = validateMergedSourceProvenance(frontmatter);
        const live = prepareSourceMarkdown(current);
        // Check the pre-merge note, including a changed url masked by source.
        if (parseClipUrl(live) !== noteUrl || live.properties.url !== properties.url || live.properties.source !== properties.source) {
          throw new ClipPageError("This clip's source URL changed while enrichment was running. No changes were saved. Retry from the Source Inbox.");
        }
        if (videoUrl && JSON.stringify(parseTranscript(live.body)) !== JSON.stringify(noteTranscript)) {
          throw new ClipPageError("This clip's transcript changed while enrichment was running. No changes were saved. Retry from the Source Inbox.");
        }
        const context = { captureBasename: capture.basename };
        validateEnrichment(
          mergedSourceRecord(frontmatter, schema, provenance.url, provenance.assetPath),
          schema,
          context,
        );
        // Web Clipper writes the clip URL to `source`; validate it even when
        // `url` is also present.
        if (provenance.source !== undefined && provenance.source !== provenance.url) {
          validateEnrichment(
            mergedSourceRecord(frontmatter, schema, provenance.source, provenance.assetPath),
            schema,
            context,
          );
        }
      },
      pageBody,
    );
    return { file, type, record, readFromPage: pageBody !== undefined, ...(captionsUnavailable ? { captionsUnavailable } : {}) };
  }
  const dir = capture.path.includes("/") ? capture.path.slice(0, capture.path.lastIndexOf("/")) : "";
  const fm = sourceFrontmatter(record, deps.baseTags, deps.resolveTags);
  const refreshKeys = new Set(schema.fields.filter((field) => field.source === "derived").map((field) => field.key));
  refreshKeys.add(ASSET_FINGERPRINT_KEY);
  const sidecar = (await findSourceSidecar(deps.app, capture.path))?.file;
  if (sidecar) {
    deps.assertActive?.();
    await deps.app.vault.process(sidecar, (current) => {
      deps.assertActive?.();
      if (!ownsSidecar(sourceProperties(current), capture.path)) throw new Error("The sidecar ownership changed. The note was not updated; retry enrichment.");
      return mergeSourceMarkdown(current, fm, undefined, undefined, refreshKeys);
    });
    return { file: sidecar, type, record, readFromPage: false };
  }
  // New names derive from the asset, never from model output. A collision is
  // another note's property, including a folder or a concurrent creation.
  const base = sanitizeFileName(capture.basename) || "Source";
  const noteContent = buildSidecarNote(record, `${capture.basename}.${capture.ext}`, deps.baseTags, deps.resolveTags);
  const fold = (path: string): string => path.normalize("NFC").toLowerCase();
  const occupied = (path: string): boolean =>
    (deps.app.vault.getAllLoadedFiles?.() ?? deps.app.vault.getFiles()).some((entry) => fold(entry.path) === fold(path));
  for (let suffix = 1; ; suffix++) {
    const stem = suffix === 1 ? base : `${base} ${suffix}`;
    const path = normalizePath(dir ? `${dir}/${stem}.md` : `${stem}.md`);
    if (occupied(path)) continue;
    deps.assertActive?.();
    try {
      const file = await deps.app.vault.create(path, noteContent);
      return { file, type, record, readFromPage: false };
    } catch (error) {
      if (!occupied(path) && !(await deps.app.vault.adapter.exists?.(path))) throw error;
    }
  }
}
