// Shared shape every CLI chat backend implements: argv, env, auth probe, and JSONL event parsing.

import type { CompletionRequest } from "../../providers/types";
import type { CliModel } from "../modelDiscovery";
import type { CliChild } from "../session";
import type { CliEvent } from "../streamJson";

export interface CliAuthStatus {
  loggedIn: boolean;
  method: string;
  /** Why the installed CLI cannot run Companion's turns, whatever its sign-in state. */
  problem?: string;
  /** The version the CLI reports with its status, when it has no version flag. */
  version?: string;
}

export type CliProbeRun = (argv: string[]) => Promise<{ stdout: string; stderr?: string; code: number }>;

/** Duck-typed CLI sign-in surface — real routers always have all three; a partial test stub is skipped, not crashed on. */
export interface CliSignInProvider {
  hasCredentials(): boolean;
  available(): boolean;
  refresh(): Promise<unknown>;
  probe?(): { executable: string; version: string; loggedIn: boolean; method: string; problem?: string } | null;
}

export interface CliArgvInput {
  model: string;
  systemPromptFile: string;
  mcpConfigJson: string;
  /** Exact bridge tool names; auto-approved on backends with a permission-prompt tool. */
  allowedTools: string[];
  maxTurns: number;
  sessionId?: string;
  resumeSessionId?: string;
  cwd: string;
  /** Per-turn backends only: this turn's prompt text (the CLI's positional argument). */
  message?: string;
  /** Per-turn backends only: prepended to `message` on the first turn only — these CLIs have no system-prompt-file flag. */
  systemPromptText?: string;
}

export interface CliCompletionArgvInput {
  model: string;
  cwd: string;
  systemPromptFile?: string;
  message?: string;
  systemPromptText?: string;
}

/** An action a protocol agent asks permission for. */
export interface AgentAction {
  agent: string;
  /** The agent's own description of the action. */
  title: string;
  /** The agent's category for it, such as read, edit or execute. */
  kind: string;
  /** Paths, content and input in full. */
  detail: string;
}

export interface CliProtocolOptions {
  cwd: string;
  model: string;
  systemPrompt: string;
  /** The chat's vault bridge. */
  mcp?: { url: string; token: string };
  resumeSessionId?: string;
  /** Asks the user about one action; without it every request is declined. */
  confirm?: (action: AgentAction) => Promise<boolean>;
}

/** A backend whose process holds a two-way conversation instead of printing events. */
export interface CliProtocol {
  /** The configured command line; empty until the user sets one. */
  commandLine: () => string;
  /** Device-local identity of the configuration that owns its sessions. */
  sessionScope?: string;
  probe: (spawn: () => CliChild) => Promise<CliAuthStatus>;
  listModels: (spawn: () => CliChild, cwd: string) => Promise<CliModel[]>;
  /** Wraps the process so user lines go in and `parseLine` lines come out. */
  connect: (child: CliChild, options: CliProtocolOptions) => CliChild;
}

/**
 * `parseLine` returns an array, not the single `CliEvent | null` in the brief: Claude's
 * stream-json assistant message can carry several tool_use blocks in one line, and
 * truncating to one silently drops tool calls. Every backend returns 0-N events per line.
 */
export interface CliBackend {
  readonly id: "claude-cli" | "codex-cli" | "opencode-cli" | "agy-cli" | "acp-cli";
  readonly label: string;
  readonly binary: string;
  /** "persistent": one process per conversation, fed over stdin (claude). "per-turn": one process per run(), prompt on stdin or as an argv (codex, opencode, agy). */
  readonly processModel: "persistent" | "per-turn";
  /** False when the backend has no `--permission-prompt-tool` equivalent; writes gate in bridgeTools instead. */
  readonly supportsPermissionPrompt: boolean;
  /** Vault tools reach this backend over MCP; false ships chat-only with a setup-card note. */
  readonly supportsMcp: boolean;
  /** Instruction fragment for setup copy, e.g. "run `claude auth login`". */
  readonly signInHint: string;
  /** Every flag buildArgv can pass; the probe reports the ones the CLI's help does not list. */
  readonly requiredFlags?: readonly string[];
  /** Prints the help of the command buildArgv runs. */
  readonly helpArgv?: readonly string[];
  readonly protocol?: CliProtocol;
  probe(run: CliProbeRun, version?: string): Promise<CliAuthStatus>;
  buildArgv(input: CliArgvInput): string[];
  /** One tool-less, MCP-less, single-turn argv for buffered completions. */
  buildCompletionArgv(input: CliCompletionArgvInput): string[];
  env?(input: CliArgvInput): Record<string, string>;
  completionEnv?(): Record<string, string>;
  parseLine(line: string): CliEvent[];
  /** The stream-json line (or backend-native message) for the request's last user message. Backends without stdin messaging return null; the caller appends the message to argv/env instead. */
  userMessageLine?(req: CompletionRequest, transcript: string | null): string | null;
  /** Optional prompt text to pipe to stdin for per-turn backends instead of placing it in argv. */
  stdinPrompt?(input: CliArgvInput): string | null;
  /** Optional prompt text to pipe to stdin for single-turn completions on per-turn backends. */
  completionStdinPrompt?(input: CliCompletionArgvInput): string | null;
}
