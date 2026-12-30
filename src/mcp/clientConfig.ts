// Pure helpers for the MCP bridge: token generation and client config snippets.

/** Generate a URL-safe random token. Requires Web Crypto — this is a bearer token. */
export function generateToken(bytes = 24): string {
  const arr = new Uint8Array(bytes);
  const c = (window as { crypto?: Crypto }).crypto;
  if (!c?.getRandomValues) {
    throw new Error("Cannot generate a secure MCP token: Web Crypto is unavailable on this device.");
  }
  c.getRandomValues(arr);
  let s = "";
  for (const b of arr) s += b.toString(16).padStart(2, "0");
  return s;
}

export interface BridgeInfo {
  port: number;
  token: string;
}

/** Env var that, when set, sources the MCP bearer token instead of plugin data. */
export const MCP_TOKEN_ENV = "OBSIDIAN_COMPANION_MCP_TOKEN";

/** The literal shell/JSON reference to the env var, for share-safe snippets. */
export function mcpTokenEnvRef(): string {
  return "${" + MCP_TOKEN_ENV + "}";
}

/** Mask a secret for display: short prefix + suffix, middle bulleted. */
export function maskToken(token: string): string {
  const t = (token ?? "").trim();
  if (!t) return "";
  if (t.length <= 8) return "•".repeat(t.length);
  return `${t.slice(0, 4)}${"•".repeat(Math.max(4, t.length - 8))}${t.slice(-4)}`;
}

export interface ResolvedToken {
  /** The real token (env wins over stored), or "" when none is configured. */
  token: string;
  source: "env" | "stored" | "none";
}

/**
 * Resolve the bearer token, preferring the environment over stored settings so a
 * user can keep the secret out of this vault's (possibly synced) data.json.
 */
export function resolveMcpToken(env: Record<string, string | undefined>, stored: string): ResolvedToken {
  const fromEnv = (env[MCP_TOKEN_ENV] ?? "").trim();
  if (fromEnv) return { token: fromEnv, source: "env" };
  const s = (stored ?? "").trim();
  if (s) return { token: s, source: "stored" };
  return { token: "", source: "none" };
}

export function bridgeUrl(port: number): string {
  return `http://127.0.0.1:${port}/mcp`;
}

/** Env-sourced tokens stay a `${VAR}` reference Claude Code expands at connect time; stored tokens go literal, as the paste snippet does. */
export function bridgeHeaderValue(resolved: ResolvedToken): string {
  return resolved.source === "env" ? mcpTokenEnvRef() : resolved.token;
}

function requireToken(token: string): string {
  const trimmed = token.trim();
  if (!trimmed) throw new Error("MCP bridge snippets require a non-empty bearer token.");
  return trimmed;
}

/** The `claude mcp add` command for Claude Code (HTTP transport). */
export function claudeCodeCommand(info: BridgeInfo): string {
  const token = requireToken(info.token);
  return `claude mcp add --transport http obsidian-vault ${bridgeUrl(info.port)} --header "Authorization: Bearer ${token}"`;
}

/** The `agy mcp add` command for Antigravity (HTTP transport). */
export function antigravityCommand(info: BridgeInfo): string {
  const token = requireToken(info.token);
  return `agy mcp add --header "Authorization: Bearer ${token}" obsidian-vault ${bridgeUrl(info.port)}`;
}

/** User configuration for Codex's streamable HTTP transport. */
export function codexConfig(info: BridgeInfo): string {
  const token = requireToken(info.token);
  const auth = token === mcpTokenEnvRef()
    ? `bearer_token_env_var = "${MCP_TOKEN_ENV}"`
    : `http_headers = { Authorization = ${JSON.stringify(`Bearer ${token}`).replaceAll(String.fromCharCode(127), "\\u007F")} }`;
  return `[mcp_servers.obsidian-vault]\nurl = "${bridgeUrl(info.port)}"\n${auth}`;
}

/** An opencode.json fragment; OpenCode reads environment variables as `{env:NAME}`. */
export function opencodeConfig(info: BridgeInfo): string {
  const token = requireToken(info.token);
  const bearer = token === mcpTokenEnvRef() ? `{env:${MCP_TOKEN_ENV}}` : token;
  const server = { type: "remote", url: bridgeUrl(info.port), oauth: false, headers: { Authorization: `Bearer ${bearer}` } };
  return JSON.stringify({ mcp: { servers: { "obsidian-vault": server } } }, null, 2);
}

/** A Gemini CLI settings.json fragment; `httpUrl` selects the streamable HTTP transport. */
export function geminiConfig(info: BridgeInfo): string {
  const token = requireToken(info.token);
  const server = { httpUrl: bridgeUrl(info.port), headers: { Authorization: `Bearer ${token}` } };
  return JSON.stringify({ mcpServers: { "obsidian-vault": server } }, null, 2);
}

/** A claude_desktop_config.json fragment (uses mcp-remote to bridge HTTP→stdio). */
export function claudeDesktopConfig(info: BridgeInfo): string {
  const token = requireToken(info.token);
  const args = ["-y", "mcp-remote", bridgeUrl(info.port), "--header", `Authorization: Bearer ${token}`];
  return JSON.stringify(
    {
      mcpServers: {
        "obsidian-vault": {
          command: "npx",
          args,
        },
      },
    },
    null,
    2,
  );
}
