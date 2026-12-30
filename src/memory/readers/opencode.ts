// Sessions kept by OpenCode, read through its own `session list` and `session export` commands.

import { COMPLETION_TITLE, opencodeBackend } from "../../cli/backends/opencode";
import type { CliRuntime } from "../../cli/runtime";
import { isRecord } from "../../records";
import type { SessionReader } from "../sessions";
import { emptyDigest, toolTarget, type SessionDigest } from "../transcript";

/** Runs one OpenCode command and resolves with what it printed. */
export type RunOpencode = (argv: string[]) => Promise<string>;

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (isRecord(v) ? v : {});
const list = (v: unknown): Json[] => (Array.isArray(v) ? v.filter(isRecord) : []);
const str = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const iso = (v: unknown): string | undefined => (num(v) > 0 ? new Date(num(v)).toISOString() : undefined);

/** `session list` stops at 100 sessions unless it is given a count. */
const EVERY_SESSION = String(2 ** 31 - 1);
const COMMAND_TIMEOUT_MS = 60_000;
const STDERR_TAIL = 500;
const FILE_TOOLS = new Set(["read", "write", "edit"]);
const PATCH_PATH = /^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+)$/gm;

function parseJson(stdout: string): unknown {
  try {
    return JSON.parse(stdout);
  } catch (e) {
    console.debug("Claude Companion: OpenCode session output parse failed", e);
    return undefined;
  }
}

export function digestOpencodeExport(stdout: string): SessionDigest {
  const data = obj(parseJson(stdout));
  if (!isRecord(data.info)) throw new Error("OpenCode returned no session export.");
  const { info } = data;
  const digest = emptyDigest("OpenCode");
  const files = new Set<string>();
  const say = (role: "user" | "assistant", text: string): void => {
    if (!text.trim()) return;
    digest.prose.push({ role, text: text.trim() });
    if (role === "user") digest.userTurns += 1;
    else digest.assistantTurns += 1;
  };
  for (const message of list(data.messages)) {
    if (message.type === "user") say("user", str(message.text) ?? "");
    if (message.type !== "assistant") continue;
    const model = obj(message.model);
    if (str(model.id)) digest.model ??= `${String(model.providerID)}/${String(model.id)}`;
    const parts = list(message.content);
    say("assistant", parts.filter((part) => part.type === "text").map((part) => str(part.text) ?? "").join("\n"));
    for (const part of parts) {
      if (part.type !== "tool") continue;
      const tool = String(part.name);
      const state = obj(part.state);
      const input = obj(state.input);
      const target = toolTarget(tool, input);
      digest.toolActions.push({ tool, ...(target ? { target } : {}) });
      if (state.status !== "completed") continue;
      if (FILE_TOOLS.has(tool) && str(input.path)) files.add(String(input.path));
      if (tool === "patch") for (const [, path] of (str(input.patchText) ?? "").matchAll(PATCH_PATH)) files.add(path!.trim());
    }
  }
  const time = obj(info.time);
  const tokens = obj(info.tokens);
  const fields = { sessionId: str(info.id), cwd: str(obj(info.location).directory), startedAt: iso(time.created), endedAt: iso(time.updated) };
  for (const [key, value] of Object.entries(fields)) if (value) digest[key as keyof typeof fields] = value;
  digest.inputTokens = num(tokens.input);
  digest.outputTokens = num(tokens.output);
  digest.filesTouched = [...files];
  return digest;
}

export function opencodeSessionReader(run: RunOpencode): SessionReader {
  return {
    async list(vaultPath) {
      const rows = parseJson(await run(["session", "list", "--max-count", EVERY_SESSION, "--format", "json", "--standalone"]));
      if (!Array.isArray(rows)) throw new Error("OpenCode returned no session list.");
      return list(rows)
        .filter((row) => str(row.id) && row.directory === vaultPath && row.title !== COMPLETION_TITLE)
        .map((row) => {
          const startedAt = iso(row.created);
          return { id: String(row.id), mtimeMs: num(row.updated), cwd: vaultPath, ...(startedAt ? { startedAt } : {}), preview: str(row.title) ?? String(row.id) };
        });
    },
    async read(session) {
      return digestOpencodeExport(await run(["session", "export", session.id, "--standalone"]));
    },
  };
}

/** Runs the installed OpenCode in `cwd`, the folder whose sessions it lists. */
export function opencodeRunner(runtime: CliRuntime, cwd: string): RunOpencode {
  return async (argv) => {
    const found = await runtime.find(opencodeBackend);
    if (!found) throw new Error("OpenCode was not found on this computer.");
    const child = runtime.spawn(found.executable, argv, cwd);
    return new Promise<string>((resolve, reject) => {
      const decoder = new TextDecoder();
      let stdout = "";
      let stderr = "";
      const timer = window.setTimeout(() => {
        child.kill("SIGTERM");
        reject(new Error("OpenCode did not answer in time."));
      }, COMMAND_TIMEOUT_MS);
      child.stdout.on("data", (chunk) => { stdout += chunk instanceof Uint8Array ? decoder.decode(chunk, { stream: true }) : String(chunk); });
      child.stderr.on("data", (chunk) => { stderr = (stderr + String(chunk)).slice(-STDERR_TAIL); });
      child.on("error", (error) => { window.clearTimeout(timer); reject(error); });
      child.on("close", (code) => {
        window.clearTimeout(timer);
        if (code === 0) resolve(stdout);
        else reject(new Error(stderr.trim() || `OpenCode exited with code ${code ?? "null"}.`));
      });
      child.stdin.end();
    });
  };
}
