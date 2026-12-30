// Shared hybrid vault search: keyword scoring + reciprocal-rank fusion with
// semantic hits. Both the chat context assembler (vaultContext) and the MCP
// vault_search tool consumed hand-rolled copies of this; one home now.

import { App, TFile, getAllTags } from "obsidian";
import { lowerSameLength } from "../text";
import { KeywordIndex } from "./keywordIndex";
import { bm25Score, matchesAny, snippetAround, termStats, tokenize, type TermMatch } from "./search";
import { reciprocalRankFusion } from "../semantic/similarity";

export interface KeywordHit {
  path: string;
  score: number;
  snippet: string;
}

/** A semantic-search fn over the local index (chat context and MCP share it). */
export type SemanticSearch = (query: string, k: number, accept?: (path: string) => boolean) => Promise<{ path: string; text: string }[]>;

const indexes = new WeakMap<App, { index: KeywordIndex; release(): void }>();

/** The vault's keyword index, created on first use and kept current from vault events. */
function keywordIndexOf(app: App): KeywordIndex {
  const existing = indexes.get(app);
  if (existing) return existing.index;
  const index = new KeywordIndex();
  const { vault } = app;
  const refs = [
    vault.on("create", (f) => { if (f instanceof TFile && f.extension === "md") index.markChanged(f.path); }),
    vault.on("modify", (f) => { if (f instanceof TFile && f.extension === "md") index.markChanged(f.path); }),
    vault.on("delete", (f) => index.remove(f.path)),
    vault.on("rename", (f, oldPath) => {
      if (!(f instanceof TFile)) return;
      if (oldPath.endsWith(".md") && f.extension === "md") {
        index.rename(oldPath, f.path);
      } else {
        index.remove(oldPath);
        index.remove(f.path);
      }
    }),
  ];
  indexes.set(app, { index, release: () => refs.forEach((ref) => vault.offref(ref)) });
  return index;
}

/** Drop the vault's keyword index and its event listeners. */
export function releaseKeywordIndex(app: App): void {
  indexes.get(app)?.release();
  indexes.delete(app);
}

/**
 * BM25-rank every markdown file (title + tags + body) the predicate accepts, best first.
 * A hit `needsSnippet` declines keeps its rank with an empty snippet, and its note is not read.
 */
export async function keywordVaultSearch(
  app: App,
  query: string,
  excludePath: string | null = null,
  accept?: (path: string) => boolean,
  needsSnippet: (rank: number, path: string) => boolean = () => true,
): Promise<KeywordHit[]> {
  const terms = tokenize(query);
  if (terms.length === 0) return [];
  const { vault } = app;
  const canUse = (file: TFile, path = file.path): boolean => (
    file.path === path && file.extension === "md" && path !== excludePath
    && (!accept || accept(path)) && vault.getAbstractFileByPath(path) === file
  );
  const files = vault.getMarkdownFiles();
  const index = keywordIndexOf(app);
  await index.fill(files, (file) => vault.cachedRead(file), canUse);

  const match = index.matcher(terms);
  const matched: Array<{ file: TFile; stats: TermMatch }> = [];
  const df = terms.map(() => 0);
  let docs = 0;
  let totalLength = 0;
  for (const file of files) {
    if (!canUse(file)) continue;
    const body = match(file.path);
    if (!body) continue;
    const cache = app.metadataCache.getFileCache(file);
    const path = lowerSameLength(file.path);
    const tags = lowerSameLength(cache ? (getAllTags(cache) ?? []).join(" ") : "");
    const stats = { ...body, inPath: terms.map((t) => path.includes(t)), inTags: terms.map((t) => tags.includes(t)) };
    docs++;
    totalLength += stats.length;
    terms.forEach((_, i) => { if (stats.counts[i]! > 0 || stats.inPath[i] || stats.inTags[i]) df[i]!++; });
    if (matchesAny(stats)) matched.push({ file, stats });
  }
  const corpus = { docs, avgLength: totalLength / Math.max(1, docs), df };
  const ranked = matched
    .map(({ file, stats }) => ({ file, path: file.path, score: bm25Score(stats, corpus) }))
    .sort((a, b) => b.score - a.score);
  const hits: Array<KeywordHit & { file: TFile }> = [];
  for (const { file, path, score } of ranked) {
    if (!canUse(file, path)) continue;
    let snippet = "";
    if (needsSnippet(hits.length, path)) {
      try {
        const content = await vault.cachedRead(file);
        if (!canUse(file, path)) continue;
        snippet = snippetAround(content, termStats(terms, "", "", content).firstIdx);
      } catch (error) {
        if (!canUse(file, path)) continue;
        throw error;
      }
    }
    hits.push({ file, path, score, snippet });
  }
  return hits.filter(({ file, path }) => canUse(file, path)).map(({ path, score, snippet }) => ({ path, score, snippet }));
}

/**
 * Fuse keyword + semantic hits into one note-deduped, ranked list via
 * reciprocal rank fusion. Each note keeps the best snippet we have (keyword
 * match excerpt, else the semantic chunk text); snippet-less hits are dropped.
 */
export function fuseKeywordAndSemantic(
  keyword: KeywordHit[],
  semantic: { path: string; text: string }[],
  limit: number,
): { path: string; snippet: string }[] {
  const snippet = new Map<string, string>();
  for (const k of keyword) if (!snippet.has(k.path)) snippet.set(k.path, k.snippet);
  for (const s of semantic) if (!snippet.has(s.path)) snippet.set(s.path, s.text);
  return reciprocalRankFusion([
    keyword.map((h) => ({ id: h.path, score: h.score })),
    semantic.map((s) => ({ id: s.path, score: 1 })),
  ])
    .slice(0, limit)
    .map((f) => ({ path: f.id, snippet: snippet.get(f.id) ?? "" }))
    .filter((x) => x.snippet);
}
