// Codex CLI backend: one `codex exec` process per turn; MCP server injected with -c overrides, never via ~/.codex.

import { CLI_MCP_SERVER, parseMcpConfig } from "../argv";
import type { CliEvent } from "../streamJson";
import { missingFlagProblem } from "./requiredFlags";
import type { CliArgvInput, CliBackend, CliCompletionArgvInput } from "./types";

export const CODEX_MCP_TOKEN_ENV = "CLAUDE_COMPANION_CODEX_MCP_TOKEN";

type Json = Record<string, unknown>;
const str = (v: unknown, fallback = ""): string => (typeof v === "string" ? v : fallback);
const num = (v: unknown): number | undefined => (typeof v === "number" ? v : undefined);
const obj = (v: unknown): Json => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});

export function buildCodexArgv(input: CliArgvInput): string[] {
  const { url } = parseMcpConfig(input.mcpConfigJson);
  const argv = [
    "exec",
    "--json",
    "-C", input.cwd,
    "--sandbox", "read-only",
    "--ignore-user-config",
    "-c", `mcp_servers.${CLI_MCP_SERVER}.url="${url}"`,
    "-c", `mcp_servers.${CLI_MCP_SERVER}.bearer_token_env_var="${CODEX_MCP_TOKEN_ENV}"`,
    // codex exec cancels any MCP call that needs approval; the bridge confirms writes itself (bridgeTools).
    "-c", `mcp_servers.${CLI_MCP_SERVER}.default_tools_approval_mode="approve"`,
  ];
  if (input.model) argv.push("-m", input.model);
  if (input.resumeSessionId) argv.push("resume", input.resumeSessionId);
  if (input.message !== undefined) argv.push("-");
  return argv;
}

/** An ephemeral run leaves no session behind for session import to list. */
export function buildCodexCompletionArgv(input: CliCompletionArgvInput): string[] {
  return ["exec", "--json", "-C", input.cwd, "--sandbox", "read-only", "--ignore-user-config", "--ephemeral", ...(input.model ? ["-m", input.model] : []), "-"];
}

/** The message, with the system prompt prepended when this is the first turn (codex has no system-prompt-file flag). */
function codexPrompt(input: CliArgvInput): string {
  return input.systemPromptText ? `${input.systemPromptText}\n\n${input.message ?? ""}` : input.message ?? "";
}

export function codexStdinPrompt(input: CliArgvInput): string | null {
  return input.message !== undefined ? codexPrompt(input) : null;
}

export function codexCompletionStdinPrompt(input: CliCompletionArgvInput): string {
  const message = input.message ?? "";
  return input.systemPromptText ? `${input.systemPromptText}\n\n${message}` : message;
}

export function codexEnv(input: CliArgvInput): Record<string, string> {
  const { token } = parseMcpConfig(input.mcpConfigJson);
  return { [CODEX_MCP_TOKEN_ENV]: token };
}

export function parseCodexLine(line: string): CliEvent[] {
  let o: Json;
  try {
    o = obj(JSON.parse(line));
  } catch (e) {
    console.debug("Claude Companion: Codex event JSON parse failed", e);
    return [];
  }
  switch (o.type) {
    case "thread.started":
      return [{ kind: "init", sessionId: str(o.thread_id), model: "", tools: [], mcp: [] }];
    case "item.completed": {
      const item = obj(o.item);
      if (item.type === "agent_message") return [{ kind: "text", delta: str(item.text) }];
      if (item.type === "command_execution") {
        return [{ kind: "toolResult", id: str(item.id), content: str(item.aggregated_output), isError: num(item.exit_code) !== 0 }];
      }
      if (item.type === "mcp_tool_call") {
        const content = Array.isArray(obj(item.result).content) ? (obj(item.result).content as unknown[]).map((c) => str(obj(c).text)).join("") : "";
        const error = str(obj(item.error).message, typeof item.error === "string" ? item.error : "");
        return [{ kind: "toolResult", id: str(item.id), content: error || content, isError: item.status !== "completed" }];
      }
      return [];
    }
    case "item.started": {
      const item = obj(o.item);
      if (item.type === "command_execution") {
        return [{ kind: "toolUse", block: { type: "tool_use", id: str(item.id), name: "shell", input: { command: str(item.command) } } }];
      }
      if (item.type === "mcp_tool_call") {
        return [{ kind: "toolUse", block: { type: "tool_use", id: str(item.id), name: `mcp__${str(item.server)}__${str(item.tool)}`, input: obj(item.arguments) } }];
      }
      return [];
    }
    case "turn.completed": {
      const u = obj(o.usage);
      const input = num(u.input_tokens);
      const output = num(u.output_tokens);
      const usage = { ...(input !== undefined ? { input_tokens: input } : {}), ...(output !== undefined ? { output_tokens: output } : {}) };
      return [{ kind: "result", subtype: "success", text: "", sessionId: "", isError: false, ...(Object.keys(usage).length > 0 ? { usage } : {}) }];
    }
    case "turn.failed":
      return [{ kind: "result", subtype: "error", text: str(obj(o.error).message, "Codex turn failed"), sessionId: "", isError: true }];
    default:
      return [];
  }
}

export const codexBackend: CliBackend = {
  id: "codex-cli",
  label: "Codex",
  binary: "codex",
  processModel: "per-turn",
  supportsPermissionPrompt: false,
  supportsMcp: true,
  signInHint: "run `codex login`",
  requiredFlags: ["--json", "-C", "--sandbox", "--ignore-user-config", "--ephemeral", "-c", "-m"],
  helpArgv: ["exec", "--help"],
  async probe(run, version = "") {
    const problem = await missingFlagProblem(codexBackend, run, version);
    if (problem) return { loggedIn: false, method: "", problem };
    const { stdout, stderr, code } = await run(["login", "status"]);
    const text = `${stdout}\n${stderr ?? ""}`.trim();
    const loggedIn = code === 0 && /^logged in/im.test(text);
    const method = /logged in using (.+)/i.exec(text)?.[1]?.trim() ?? "";
    return { loggedIn, method };
  },
  buildArgv: buildCodexArgv,
  buildCompletionArgv: buildCodexCompletionArgv,
  stdinPrompt: codexStdinPrompt,
  completionStdinPrompt: codexCompletionStdinPrompt,
  env: codexEnv,
  parseLine: parseCodexLine,
};
