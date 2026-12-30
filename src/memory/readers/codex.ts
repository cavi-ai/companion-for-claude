// Sessions recorded by Codex: one rollout JSONL file per thread under
// <Codex home>/sessions/YYYY/MM/DD, which Codex later compresses to .jsonl.zst.
// Pure: the file system is injected.

import { isRecord } from "../../records";
import type { SessionMeta, SessionReader } from "../sessions";
import { clipTarget, emptyDigest, previewOf, toolTarget, type SessionDigest } from "../transcript";

export interface RolloutFiles {
  /** Absolute paths of the rollout files under `root`; empty when it does not exist. */
  list(root: string): Promise<string[]>;
  firstLine(path: string): Promise<string>;
  read(path: string): Promise<string>;
  mtimeMs(path: string): Promise<number>;
  /** Why the file cannot be read on this computer; null when it can. */
  unreadable(path: string): string | null;
}

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (isRecord(v) ? v : {});
const str = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

/** Headers opened at once while looking for the vault's sessions. */
const SCAN_BATCH = 32;

function parseRecord(line: string): Json | null {
  try {
    const record: unknown = JSON.parse(line);
    return isRecord(record) ? record : null;
  } catch (e) {
    console.debug("Claude Companion: Codex session line parse failed", e);
    return null;
  }
}

/** The session record that opens a rollout, when it is a top-level thread run in `vaultPath`. */
function vaultThread(line: string, vaultPath: string): boolean {
  const record = parseRecord(line);
  const meta = obj(record?.payload);
  return record?.type === "session_meta" && meta.cwd === vaultPath && meta.history_mode === "paginated" && meta.parent_thread_id === undefined;
}

/** The script of a `shell -lc script` call, otherwise the whole command. */
function commandText(command: unknown): string {
  const argv = Array.isArray(command) ? command.map(String) : [];
  return argv.length === 3 && /^-[a-z]*c$/.test(argv[1]!) ? argv[2]! : argv.join(" ");
}

function messageText(content: unknown): string {
  return (Array.isArray(content) ? content : []).map((part) => str(obj(part).text) ?? "").filter(Boolean).join("\n").trim();
}

export function digestCodexRollout(jsonl: string): SessionDigest {
  const digest = emptyDigest("Codex");
  const files = new Set<string>();
  const say = (role: "user" | "assistant", content: unknown): void => {
    const text = messageText(content);
    if (!text) return;
    digest.prose.push({ role, text });
    if (role === "user") digest.userTurns += 1;
    else digest.assistantTurns += 1;
  };
  const complete = (item: Json): void => {
    if (item.type === "UserMessage") say("user", item.content);
    else if (item.type === "AgentMessage") say("assistant", item.content);
    else if (item.type === "CommandExecution") digest.toolActions.push({ tool: "shell", target: clipTarget(commandText(item.command)) });
    else if (item.type === "McpToolCall") {
      const target = toolTarget("", obj(item.arguments));
      digest.toolActions.push({ tool: `mcp__${String(item.server)}__${String(item.tool)}`, ...(target ? { target } : {}) });
    } else if (item.type === "FileChange" && item.status === "completed") {
      for (const [path, change] of Object.entries(obj(item.changes))) {
        const { type, move_path: movedTo } = obj(change);
        digest.toolActions.push({ tool: `file ${String(type)}`, target: clipTarget(path) });
        files.add(path);
        if (typeof movedTo === "string") files.add(movedTo);
      }
    }
  };

  for (const line of jsonl.split("\n")) {
    if (!line.trim()) continue;
    const record = parseRecord(line);
    if (!record) continue;
    const at = str(record.timestamp);
    if (at) {
      digest.startedAt ??= at;
      digest.endedAt = at;
    }
    const payload = obj(record.payload);
    if (record.type === "session_meta") {
      const id = str(payload.id);
      const cwd = str(payload.cwd);
      const branch = str(obj(payload.git).branch);
      if (id) digest.sessionId ??= id;
      if (cwd) digest.cwd ??= cwd;
      if (branch) digest.gitBranch ??= branch;
    } else if (record.type === "turn_context") {
      const model = str(payload.model);
      if (model) digest.model ??= model;
    } else if (record.type === "event_msg" && payload.type === "item_completed") {
      complete(obj(payload.item));
    } else if (record.type === "event_msg" && payload.type === "token_count" && isRecord(payload.info)) {
      // Codex reports the running total, with cached input counted inside the input.
      const total = obj(payload.info.total_token_usage);
      digest.inputTokens = Math.max(0, num(total.input_tokens) - num(total.cached_input_tokens));
      digest.outputTokens = num(total.output_tokens);
    }
  }
  digest.filesTouched = [...files];
  return digest;
}

export function codexSessionReader(files: RolloutFiles, root: string): SessionReader {
  return {
    async list(vaultPath, onWarning) {
      const paths = await files.list(root);
      const newest = new Map<string, SessionMeta>();
      let warning: string | null = null;
      for (let i = 0; i < paths.length; i += SCAN_BATCH) {
        // Rollouts can disappear or become unreadable after enumeration.
        await Promise.allSettled(paths.slice(i, i + SCAN_BATCH).map(async (path) => {
          const unreadable = files.unreadable(path);
          if (unreadable) {
            warning ??= unreadable;
            return;
          }
          if (!vaultThread(await files.firstLine(path), vaultPath)) return;
          const [text, mtimeMs] = await Promise.all([files.read(path), files.mtimeMs(path)]);
          const { sessionId: id = path, model, gitBranch, cwd, startedAt, prose } = digestCodexRollout(text);
          // A reverted thread keeps its id and continues in a new file.
          if ((newest.get(id)?.mtimeMs ?? -1) >= mtimeMs) return;
          newest.set(id, {
            id, path, mtimeMs, preview: previewOf(prose, id),
            ...(model ? { model } : {}), ...(gitBranch ? { gitBranch } : {}), ...(cwd ? { cwd } : {}), ...(startedAt ? { startedAt } : {}),
          });
        }));
      }
      if (warning) onWarning?.(warning);
      return [...newest.values()];
    },
    async read(session) {
      if (!session.path) throw new Error("This Codex session has no file to read.");
      return digestCodexRollout(await files.read(session.path));
    },
  };
}
