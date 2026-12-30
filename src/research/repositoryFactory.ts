// The one place a ResearchRepository gets wired to a live vault. Both the
// in-app research views (main.ts) and the MCP vault tools used to hand-roll
// this ~35-line factory each — same readNotes, same folder prefixes, same IO.
// Callers differ only in write-path policy (the MCP surface asserts paths) and
// whether binary reads are exposed.

import { App, TFile, normalizePath, parseYaml } from "obsidian";
import { ResearchRepository } from "./repository";
import { parseResearchRecord, type ResearchNoteInput } from "./parse";
import { captureSection } from "./render";
import { prepareSourceMarkdown, renderSourceMarkdown } from "../sources/sourceMarkdown";
import { frontmatterBlock, readFrontmatter } from "../markdown/frontmatter";

export interface ResearchRepositoryFactoryOptions {
  /** Create missing parent folders before createWithParents writes. */
  ensureFolder: (folder: string) => Promise<void>;
  /** Write-path normalizer: normalizePath in-app, assertVaultPath on the MCP surface. */
  normalizeWritePath?: (path: string) => string;
  /** Expose readBinary for current source-asset fingerprints. */
  includeBinary?: boolean;
  /** Refuse unexpectedly large binary reads before allocating renderer memory. */
  maxBinaryBytes?: number;
}

export const DEFAULT_MAX_RESEARCH_BINARY_BYTES = 25 * 1024 * 1024;

/** Folders (under a project) that hold research records. */
const PROJECT_PREFIXES = ["Sources", "Evidence", "Claims", "Questions", "Documents"];

export function createResearchRepository(app: App, opts: ResearchRepositoryFactoryOptions): ResearchRepository {
  const normalizeWrite = opts.normalizeWritePath ?? ((p: string) => normalizePath(p));

  const readNotes = async (files: TFile[]): Promise<ResearchNoteInput[]> =>
    Promise.all(
      files.map(async (file) => {
        const content = await app.vault.cachedRead(file);
        const block = frontmatterBlock(content);
        const body = block ? content.slice(block.end) : content;
        // Metadata indexing can lag writes; keep frontmatter and body on one revision.
        const frontmatter = readFrontmatter(content, parseYaml) ?? undefined;
        return { path: file.path, ...(frontmatter ? { frontmatter } : {}), body };
      }),
    );

  return new ResearchRepository({
    listMarkdown: () => readNotes(app.vault.getMarkdownFiles()),
    listProjectMarkdown: (projectPath) => {
      const folder = projectPath.slice(0, -"/Project.md".length);
      const prefixes = PROJECT_PREFIXES.map((name) => `${folder}/${name}/`);
      return readNotes(app.vault.getMarkdownFiles().filter((file) => file.path === projectPath || prefixes.some((prefix) => file.path.startsWith(prefix))));
    },
    pathExists: (path) => Boolean(app.vault.getAbstractFileByPath(normalizeWrite(path))),
    fillWebCapture: async (source, text, fingerprint, metadata) => {
      const file = app.vault.getAbstractFileByPath(normalizeWrite(source.path));
      if (!(file instanceof TFile)) throw new Error(`Research source not found: ${source.path}`);
      await app.vault.process(file, current => {
        const prepared = prepareSourceMarkdown(current);
        const { properties: frontmatter, body } = prepared;
        const { record, issues } = parseResearchRecord({ path: file.path, frontmatter, body });
        if (issues.length || record?.type !== "research-source" || record.sourceKind !== "web"
            || record.project !== source.project || record.url !== source.url || record.asset
            || record.capturedContent !== undefined || "content_fingerprint" in frontmatter) {
          throw new Error("Source changed during capture. Reload the source before retrying.");
        }
        // Preserve human annotations and YAML formatting in the same atomic write.
        prepared.document.set("content_fingerprint", fingerprint);
        if (!record.authors?.length && metadata.authors?.length) prepared.document.set("authors", metadata.authors);
        if (!record.published && metadata.published) prepared.document.set("published", metadata.published);
        const at = body.search(/^## Notes[ \t]*$/m);
        const split = at < 0 ? body.length : at;
        prepared.body = body.slice(0, split) + (at < 0 ? "\n\n" : "") + captureSection(text) + "\n\n" + body.slice(split);
        return renderSourceMarkdown(prepared);
      });
    },
    createWithParents: async (path, content) => {
      const normalized = normalizeWrite(path);
      if (app.vault.getAbstractFileByPath(normalized)) throw new Error(`File already exists: ${normalized}`);
      await opts.ensureFolder(normalized.slice(0, normalized.lastIndexOf("/")));
      await app.vault.create(normalized, content);
    },
    updateFrontmatter: async (path, mutator) => {
      const file = app.vault.getAbstractFileByPath(normalizeWrite(path));
      if (!(file instanceof TFile)) throw new Error(`Research note not found: ${path}`);
      await app.fileManager.processFrontMatter(file, mutator);
    },
    updateText: async (path, updater) => {
      const file = app.vault.getAbstractFileByPath(normalizeWrite(path));
      if (!(file instanceof TFile)) throw new Error(`Research note not found: ${path}`);
      await app.vault.process(file, updater);
    },
    ...(opts.includeBinary
      ? {
          readBinary: async (path: string) => {
            const file = app.vault.getAbstractFileByPath(normalizePath(path));
            if (!(file instanceof TFile)) throw new Error(`Research source asset not found: ${path}`);
            const limit = opts.maxBinaryBytes ?? DEFAULT_MAX_RESEARCH_BINARY_BYTES;
            if (file.stat.size > limit) throw new Error(`Research source asset exceeds the ${Math.floor(limit / (1024 * 1024))} MiB fingerprint limit: ${path}`);
            return new Uint8Array(await app.vault.readBinary(file));
          },
        }
      : {}),
  }, app.vault);
}
