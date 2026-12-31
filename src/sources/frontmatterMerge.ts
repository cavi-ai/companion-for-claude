import { App, TFile } from "obsidian";
import { normalizeTags, type FrontmatterData } from "../indexing/frontmatter";
import { assertBodyPreserved, containsSecretBearingContent, EnrichmentQualityError } from "./enrichmentQuality";
import { authorNames } from "./author";
import { prepareSourceMarkdown, renderSourceMarkdown } from "./sourceMarkdown";
import { clipNeedsPage, sourceUrlFromProperties } from "./detect";
import { isResearchType } from "../research/types";
import { ENRICHED_AT_KEY } from "./sourceNote";

export type MergedFrontmatterValidator = (frontmatter: Readonly<Record<string, unknown>>, current: string) => void;

/** Merge source-owned keys atomically against the vault's current content. */
function unionTags(existing: unknown, added: unknown): string[] {
  const toList = (v: unknown): string[] =>
    Array.isArray(v) ? v.map(String) : typeof v === "string" && v.trim() ? [v.trim()] : [];
  return normalizeTags([...toList(existing), ...toList(added)]);
}

const SYSTEM_KEYS = new Set(["type", "source_enriched", "schema_version", "enriched_by", ENRICHED_AT_KEY]);

function missing(value: unknown): boolean {
  return (
    value === undefined
    || value === null
    || (typeof value === "string" && value.trim().length === 0)
    || (Array.isArray(value) && value.every((item) => item === null || item === undefined || (typeof item === "string" && item.trim().length === 0)))
  );
}

/** Parse the actual note, never a potentially stale metadata-cache entry. */
export function sourceProperties(content: string): Record<string, unknown> {
  return prepareSourceMarkdown(content).properties;
}

/** Keep valid properties (including lists of wikilinks) in their original form. */
export function clipBylineRepairs(properties: Record<string, unknown>, video: boolean): Record<string, string | string[]> {
  const repairs: Record<string, string | string[]> = {};
  for (const key of video ? ["author", "authors", "channel"] : ["author", "authors"]) {
    const raw = properties[key];
    if (raw == null) continue;
    if (containsSecretBearingContent(raw)) throw new EnrichmentQualityError([`fields.${key}: contains secret-bearing content`]);
    const names = authorNames(raw);
    if (typeof raw === "string" && names.length) continue;
    if (Array.isArray(raw) && raw.length === names.length && raw.every((item) => typeof item === "string")) continue;
    repairs[key] = key === "authors" ? names : names.join(", ");
  }
  return repairs;
}

/**
 * Pure merge of source-owned keys. Live values win; system enrichment markers
 * deliberately refresh. The body is preserved, except that `fillBody` fills a
 * body that is still empty or URL-only (a clip read from its source page).
 */
export function mergeSourceMarkdown(
  content: string,
  fm: FrontmatterData,
  validateMerged?: MergedFrontmatterValidator,
  fillBody?: string,
  refreshKeys?: ReadonlySet<string>,
): string {
  const prepared = prepareSourceMarkdown(content);
  const { properties: frontmatter, body, eol } = prepared;
  if (fm.source_enriched === true && (isResearchType(frontmatter.type) || frontmatter.type === "triage")) {
    throw new EnrichmentQualityError(["Research records cannot be enriched as clippings."]);
  }
  if (fm.source_enriched === true && typeof fm.author === "string") {
    for (const [key, value] of Object.entries(clipBylineRepairs(frontmatter, fm.type === "video"))) {
      frontmatter[key] = value;
      prepared.document.set(key, value);
    }
  }
  for (const [key, value] of Object.entries(fm)) {
    if (value === undefined) continue;
    if (key === "tags") {
      frontmatter[key] = unionTags(frontmatter[key], value);
      prepared.document.set(key, frontmatter[key]);
      continue;
    }
    if (SYSTEM_KEYS.has(key) || refreshKeys?.has(key) || missing(frontmatter[key])) {
      frontmatter[key] = value;
      prepared.document.set(key, value);
    }
  }

  validateMerged?.(frontmatter, content);

  // Text written into the note since the page was read wins over the page.
  const filled = fillBody?.trim() && clipNeedsPage(body, sourceUrlFromProperties(frontmatter))
    ? `${fillBody.trim().replace(/\r?\n/g, eol)}${eol}` : undefined;
  const output = renderSourceMarkdown({ ...prepared, body: filled ?? body });
  if (filled === undefined) assertBodyPreserved(content, output);
  return output;
}

export async function applySourceFrontmatter(
  app: App,
  file: TFile,
  fm: FrontmatterData,
  validateMerged?: MergedFrontmatterValidator,
  fillBody?: string,
): Promise<void> {
  await app.vault.process(file, (current) => mergeSourceMarkdown(current, fm, validateMerged, fillBody));
}
