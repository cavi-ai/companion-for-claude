// Pure argv for the Claude Code CLI chat backend. Every flag here is load-bearing for security.

export const CLI_MCP_SERVER = "obsidian-vault";
export const CLI_PERMISSION_TOOL = "permission_prompt";

const PREFIX = `mcp__${CLI_MCP_SERVER}__`;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function cliToolName(tool: string): string {
  return `${PREFIX}${tool}`;
}

export function stripCliToolName(name: string): string {
  return name.startsWith(PREFIX) ? name.slice(PREFIX.length) : name;
}

export function mcpConfigJson(port: number, token: string): string {
  return JSON.stringify({
    mcpServers: { [CLI_MCP_SERVER]: { type: "http", url: `http://127.0.0.1:${port}/mcp`, headers: { Authorization: `Bearer ${token}` } } },
  });
}

/** Recovers the bridge url + bearer token from mcpConfigJson for backends that don't take Claude's --mcp-config shape. */
export function parseMcpConfig(json: string): { url: string; token: string } {
  const parsed = JSON.parse(json) as { mcpServers?: Record<string, { url?: string; headers?: { Authorization?: string } }> };
  const server = parsed.mcpServers?.[CLI_MCP_SERVER];
  const url = server?.url ?? "";
  const auth = server?.headers?.Authorization ?? "";
  const token = auth.startsWith("Bearer ") ? auth.slice("Bearer ".length) : "";
  return { url, token };
}

export interface CliArgvInput {
  model: string;
  systemPromptFile: string;
  mcpConfigJson: string;
  /** Path to a 0600 temp file holding the MCP config JSON so bearer tokens stay off argv. */
  mcpConfigFile?: string;
  /** Exact bridge tool names; auto-approved. Writes stay off this list so they route to the permission tool. */
  allowedTools: string[];
  maxTurns: number;
  sessionId?: string;
  resumeSessionId?: string;
}

export function buildClaudeArgv(i: CliArgvInput): string[] {
  for (const t of i.allowedTools) {
    if (t.includes("*") || !t.startsWith(PREFIX)) throw new Error(`allowedTools must name bridge tools exactly: ${t}`);
  }
  const ids = [i.sessionId, i.resumeSessionId].filter((id): id is string => id !== undefined);
  if (ids.length !== 1) throw new Error("Exactly one sessionId or resumeSessionId is required");
  if (!UUID.test(ids[0]!)) throw new Error("session id must be a UUID");
  if (!Number.isInteger(i.maxTurns) || i.maxTurns < 1) throw new Error("maxTurns must be a positive integer");
  const mcpConfig = i.mcpConfigFile ?? i.mcpConfigJson;
  if (!i.mcpConfigFile && mcpConfig.includes("Bearer ")) {
    throw new Error("Refusing to pass MCP config with Bearer token on argv; use mcpConfigFile");
  }
  return [
    "-p",
    "--output-format", "stream-json",
    "--input-format", "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--tools", "",
    "--strict-mcp-config",
    "--setting-sources", "",
    "--permission-mode", "default",
    "--max-turns", String(i.maxTurns),
    ...(i.model ? ["--model", i.model] : []),
    "--append-system-prompt-file", i.systemPromptFile,
    "--mcp-config", mcpConfig,
    "--permission-prompt-tool", cliToolName(CLI_PERMISSION_TOOL),
    ...(i.resumeSessionId ? ["--resume", i.resumeSessionId] : ["--session-id", i.sessionId!]),
    ...(i.allowedTools.length > 0 ? ["--allowedTools", i.allowedTools.join(",")] : []),
  ];
}

/** Starts Claude Code for the initialize handshake alone: no tools, no user settings, no saved session. */
export const CLAUDE_MODELS_ARGV: readonly string[] = [
  "-p",
  "--output-format", "stream-json",
  "--input-format", "stream-json",
  "--verbose",
  "--tools", "",
  "--strict-mcp-config",
  "--setting-sources", "",
  "--no-session-persistence",
];

export function buildClaudeCompletionArgv(i: { model: string; systemPromptFile?: string }): string[] {
  if (!i.systemPromptFile) throw new Error("systemPromptFile is required");
  return [
    "-p",
    "--output-format", "stream-json",
    "--input-format", "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--tools", "",
    "--strict-mcp-config",
    "--setting-sources", "",
    "--no-session-persistence",
    "--max-turns", "1",
    ...(i.model ? ["--model", i.model] : []),
    "--system-prompt-file", i.systemPromptFile,
  ];
}
