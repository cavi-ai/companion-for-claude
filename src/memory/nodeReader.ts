// Node-backed file ports for the sessions Claude Code and Codex record.
//
// DESKTOP-ONLY: this module imports node builtins (fs/os/path). It must be
// reached via a lazy `await import("./nodeReader")` behind a Platform.isMobile
// guard — never statically imported — or the plugin fails to load on mobile,
// where these builtins don't exist. The pure discovery logic lives in
// sessions.ts (no Node), which is safe to import anywhere.

import type { RolloutFiles } from "./readers/codex";
import type { SessionFile, SessionFiles } from "./sessions";

/** The part of node:zlib that reads zstd; empty on a Node without it. */
export type ZstdPort = Partial<Pick<typeof import("node:zlib"), "createZstdDecompress">>;

// Node builtins are pulled in at runtime via Electron's `window.require` rather
// than a static `import`, so the bundle never references them — that's what keeps
// the plugin loadable on mobile. This module only runs on desktop (it's reached
// through a lazy `await import()` behind a Platform.isMobile guard), where
// `window.require` exists.
const nodeRequire = (window as { require: (m: string) => unknown }).require;
const nodeFs = nodeRequire("node:fs/promises") as typeof import("node:fs/promises");
const nodeOs = nodeRequire("node:os") as typeof import("node:os");
const nodePath = nodeRequire("node:path") as typeof import("node:path");
const nodeProcess = nodeRequire("node:process") as typeof import("node:process");
const nodeStream = nodeRequire("node:stream") as typeof import("node:stream");
const nodeZlib = nodeRequire("node:zlib") as ZstdPort;

/** Absolute ~/.claude/projects root for the current user. */
export function defaultProjectsRoot(): string {
  return nodePath.join(nodeOs.homedir(), ".claude", "projects");
}

/** Real reader over the local filesystem (Electron/node). */
export const nodeSessionFiles: SessionFiles = {
  async listFiles(projectDir: string): Promise<SessionFile[]> {
    let names: string[];
    try {
      names = await nodeFs.readdir(projectDir);
    } catch (e) {
      console.debug("Claude Companion: session dir read failed", e);
      return []; // dir absent → no sessions for this vault
    }
    const out: SessionFile[] = [];
    for (const name of names) {
      if (!name.endsWith(".jsonl")) continue;
      const path = nodePath.join(projectDir, name);
      try {
        const s = await nodeFs.stat(path);
        out.push({ id: name.replace(/\.jsonl$/, ""), path, mtimeMs: s.mtimeMs });
      } catch (e) {
        console.debug("Claude Companion: session file stat failed", e);
      }
    }
    return out;
  },
  read(path: string): Promise<string> {
    return nodeFs.readFile(path, "utf8");
  },
};

/** Codex's sessions folder: under CODEX_HOME when it is set, otherwise ~/.codex. */
export function codexSessionsRoot(): string {
  return nodePath.join(nodeProcess.env.CODEX_HOME || nodePath.join(nodeOs.homedir(), ".codex"), "sessions");
}

const COMPRESSED = ".zst";
const NO_ZSTD = "This Obsidian version cannot read compressed Codex sessions (zstd).";

/** Codex's rollout files, plain and compressed; `zlib` decides whether compressed ones can be read. */
export function rolloutFilesWith(zlib: ZstdPort): RolloutFiles {
  /** The file's text in chunks. Leaving the loop early closes the file. */
  async function* text(path: string): AsyncGenerator<string> {
    const compressed = path.endsWith(COMPRESSED);
    if (compressed && !zlib.createZstdDecompress) throw new Error(NO_ZSTD);
    const source = (await nodeFs.open(path)).createReadStream();
    // A failure in either stream reaches the loop below through the decompressor.
    const bytes: AsyncIterable<Uint8Array> = compressed && zlib.createZstdDecompress ? nodeStream.pipeline(source, zlib.createZstdDecompress(), () => {}) : source;
    const decoder = new TextDecoder();
    for await (const chunk of bytes) yield decoder.decode(chunk, { stream: true });
    yield decoder.decode();
  }
  return {
    async list(root) {
      try {
        const names = new Set(await nodeFs.readdir(root, { recursive: true }));
        return [...names]
          .filter((name) => /^rollout-.*\.jsonl(\.zst)?$/.test(nodePath.basename(name)))
          // Codex reads the plain file when both exist.
          .filter((name) => !name.endsWith(COMPRESSED) || !names.has(name.slice(0, -COMPRESSED.length)))
          .map((name) => nodePath.join(root, name));
      } catch (e) {
        console.debug("Claude Companion: Codex sessions folder read failed", e);
        return [];
      }
    },
    async firstLine(path) {
      let line = "";
      for await (const chunk of text(path)) {
        const end = chunk.indexOf("\n");
        if (end >= 0) return line + chunk.slice(0, end);
        line += chunk;
      }
      return line;
    },
    async read(path) {
      let all = "";
      for await (const chunk of text(path)) all += chunk;
      return all;
    },
    mtimeMs: async (path) => (await nodeFs.stat(path)).mtimeMs,
    unreadable: (path) => (path.endsWith(COMPRESSED) && !zlib.createZstdDecompress ? NO_ZSTD : null),
  };
}

export const nodeRolloutFiles: RolloutFiles = rolloutFilesWith(nodeZlib);
