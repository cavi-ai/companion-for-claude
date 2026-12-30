// The reader every host's sessions come through, and discovery of Claude Code's
// own. PURE / Node-free: the FS is reached through injected ports, so this module
// is safe to import on any platform (mobile included). The real node-fs ports
// live in the desktop-only ./nodeReader module (lazy-imported behind isMobile).

import { digestTranscript, previewOf, type SessionDigest } from "./transcript";

/**
 * Encode an absolute cwd into the directory name Claude Code uses under
 * ~/.claude/projects/. Confirmed on-disk: every non-alphanumeric char → "-"
 * (so "/a/.b" → "-a--b"). Lossy in reverse — we match the exact `cwd` field
 * inside the records, not by decoding this name.
 */
export function encodeProjectDir(vaultPath: string): string {
  return vaultPath.replace(/[^A-Za-z0-9]/g, "-");
}

/** One discovered transcript file (cheap stat, no parse yet). */
export interface SessionFile {
  id: string; // the <id> in <id>.jsonl — a stable handle
  path: string; // absolute path to the .jsonl
  mtimeMs: number;
}

/** Parsed, list-ready metadata for a session. */
export interface SessionMeta extends Omit<SessionFile, "path"> {
  /** Set when the host keeps the session in a file of its own. */
  path?: string;
  sessionId?: string;
  model?: string;
  gitBranch?: string;
  cwd?: string;
  startedAt?: string;
  /** First user prose line, truncated, or the host's own title — the picker's label. */
  preview: string;
}

/** One host's sessions: which ones ran in a vault, and what happened in each. */
export interface SessionReader {
  list(vaultPath: string, onWarning?: (message: string) => void): Promise<SessionMeta[]>;
  read(session: SessionMeta): Promise<SessionDigest>;
}

/** A listed session with the host it came from. */
export interface HostSession extends SessionMeta {
  host: string;
  digest(): Promise<SessionDigest>;
}

/** Injected IO boundary; real impl uses node fs (desktop), tests use fixtures. */
export interface SessionFiles {
  listFiles(projectDir: string): Promise<SessionFile[]>;
  read(path: string): Promise<string>;
}

/** Build list metadata by parsing the transcript (reuses the one parser, DRY). */
export function metaFromTranscript(file: SessionFile, jsonl: string): SessionMeta {
  const d = digestTranscript(jsonl);
  return {
    ...file,
    ...(d.sessionId !== undefined ? { sessionId: d.sessionId } : {}),
    ...(d.model !== undefined ? { model: d.model } : {}),
    ...(d.gitBranch !== undefined ? { gitBranch: d.gitBranch } : {}),
    ...(d.cwd !== undefined ? { cwd: d.cwd } : {}),
    ...(d.startedAt !== undefined ? { startedAt: d.startedAt } : {}),
    preview: previewOf(d.prose, file.id),
  };
}

/**
 * List this vault's sessions, newest first. Scopes by the exact `cwd` field when
 * present (a session with no cwd is kept — better to show than silently drop).
 */
export async function listSessionsForVault(
  reader: SessionFiles,
  vaultPath: string,
  projectsRoot: string,
): Promise<SessionMeta[]> {
  const dir = `${projectsRoot}/${encodeProjectDir(vaultPath)}`;
  const files = await reader.listFiles(dir);
  const metas = await Promise.all(
    files.map(async (f) => metaFromTranscript(f, await reader.read(f.path))),
  );
  return metas
    .filter((m) => !m.cwd || m.cwd === vaultPath)
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/** Drop sessions whose ids Companion's own chats own, so a chat is never ingested twice. */
export function excludeSessions<S extends SessionMeta>(sessions: S[], ids: Iterable<string | undefined>): S[] {
  const skip = new Set([...ids].filter((id): id is string => typeof id === "string"));
  return sessions.filter((s) => !skip.has(s.id));
}
