// OpenCode CLI backend: one `opencode run --format json` process per turn, in the directory it is spawned in; config travels in OPENCODE_CONFIG_CONTENT, never a config file.

import { CLI_MCP_SERVER, cliToolName, parseMcpConfig } from "../argv";
import type { CliEvent } from "../streamJson";
import { missingFlagProblem } from "./requiredFlags";
import type { CliArgvInput, CliBackend, CliCompletionArgvInput } from "./types";

type Json = Record<string, unknown>;
const str = (v: unknown, fallback = ""): string => (typeof v === "string" ? v : fallback);
const obj = (v: unknown): Json => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});

/** Only a private server reads this process's environment, which carries the vault server config. */
const RUN = ["run", "--format", "json", "--standalone"];

/** Blocks every plugin that is not built in; the user's choice of built-in plugins stands. */
const PLUGIN_POLICY = [{ action: "plugin.use", resource: "*", effect: "deny" }];

const TOOL_PREFIX = `${CLI_MCP_SERVER}_`;

export function buildOpencodeArgv(input: CliArgvInput): string[] {
  const argv = [...RUN];
  if (input.model) argv.push("--model", input.model);
  if (input.resumeSessionId) argv.push("--session", input.resumeSessionId);
  return argv;
}

/** Names the sessions of one-shot requests, so session import can leave them out. */
export const COMPLETION_TITLE = "Companion utility request";

/** An archived session stays out of OpenCode's session picker and inbox. */
export function buildOpencodeCompletionArgv(input: CliCompletionArgvInput): string[] {
  return [...RUN, ...(input.model ? ["--model", input.model] : []), "--archived", "--title", COMPLETION_TITLE];
}

/** The message, with the system prompt prepended when there is one (opencode has no system-prompt flag). */
function opencodePrompt(input: CliArgvInput | CliCompletionArgvInput): string {
  const message = input.message ?? "";
  return input.systemPromptText ? `${input.systemPromptText}\n\n${message}` : message;
}

export function opencodeEnv(input: CliArgvInput): Record<string, string> {
  const { url, token } = parseMcpConfig(input.mcpConfigJson);
  return configEnv({
    policies: PLUGIN_POLICY,
    mcp: { servers: { [CLI_MCP_SERVER]: { type: "remote", url, headers: { Authorization: `Bearer ${token}` }, oauth: false, codemode: false } } },
    // A non-interactive run rejects any call that asks; the bridge confirms writes itself (bridgeTools).
    permissions: [{ action: `${TOOL_PREFIX}*`, resource: "*", effect: "allow" }],
  });
}

function configEnv(config: Json): Record<string, string> {
  return { OPENCODE_CONFIG_CONTENT: JSON.stringify(config) };
}

function toolName(name: string): string {
  return name.startsWith(TOOL_PREFIX) ? cliToolName(name.slice(TOOL_PREFIX.length)) : name;
}

export function parseOpencodeLine(line: string): CliEvent[] {
  let o: Json;
  try {
    o = obj(JSON.parse(line));
  } catch (e) {
    console.debug("Claude Companion: OpenCode event JSON parse failed", e);
    return [];
  }
  const part = obj(o.part);
  switch (o.type) {
    case "step_start":
      return [{ kind: "init", sessionId: str(o.sessionID), model: "", tools: [], mcp: [] }];
    case "text":
      return [{ kind: "text", delta: str(part.text) }];
    case "tool_use": {
      const state = obj(part.state);
      const id = str(part.id);
      const isError = state.status === "error";
      return [
        { kind: "toolUse", block: { type: "tool_use", id, name: toolName(str(part.tool)), input: obj(state.input) } },
        { kind: "toolResult", id, content: str(isError ? state.error : state.output), isError },
      ];
    }
    case "step_finish":
      // Another step or an error can follow any step, so the turn ends with the process.
      if (part.reason !== "length") return [];
      return [{ kind: "result", subtype: "length", text: "OpenCode stopped at the model's output limit.", sessionId: str(o.sessionID), isError: true }];
    case "retry":
      return [{ kind: "retry", attempt: typeof o.attempt === "number" ? o.attempt : 0, error: str(obj(o.error).message, "unknown") }];
    case "error":
      return [{ kind: "result", subtype: "error", text: str(obj(o.error).message, "OpenCode run failed"), sessionId: str(o.sessionID), isError: true }];
    default:
      return [];
  }
}

/** Stored credentials and environment keys across the integrations `auth list --format json` prints. */
function countConnections(stdout: string): number {
  try {
    const integrations: unknown = JSON.parse(stdout);
    if (!Array.isArray(integrations)) return 0;
    return integrations.reduce<number>((sum, entry) => {
      const { connections } = obj(entry);
      return sum + (Array.isArray(connections) ? connections.length : 0);
    }, 0);
  } catch (e) {
    console.debug("Claude Companion: OpenCode auth list JSON parse failed", e);
    return 0;
  }
}

export const opencodeBackend: CliBackend = {
  id: "opencode-cli",
  label: "OpenCode",
  binary: "opencode",
  processModel: "per-turn",
  supportsPermissionPrompt: false,
  supportsMcp: true,
  signInHint: "run `opencode auth login`",
  requiredFlags: ["--format", "--standalone", "--model", "--session", "--archived", "--title"],
  helpArgv: ["run", "--help"],
  async probe(run, version = "") {
    const problem = await missingFlagProblem(opencodeBackend, run, version);
    if (problem) return { loggedIn: false, method: "", problem };
    const { stdout, code } = await run(["auth", "list", "--format", "json", "--standalone"]);
    const count = code === 0 ? countConnections(stdout) : 0;
    return { loggedIn: count > 0, method: count > 0 ? `${count} credential${count === 1 ? "" : "s"}` : "" };
  },
  buildArgv: buildOpencodeArgv,
  buildCompletionArgv: buildOpencodeCompletionArgv,
  stdinPrompt: (input) => (input.message !== undefined ? opencodePrompt(input) : null),
  completionStdinPrompt: opencodePrompt,
  env: opencodeEnv,
  completionEnv: () => configEnv({ policies: PLUGIN_POLICY }),
  parseLine: parseOpencodeLine,
};
