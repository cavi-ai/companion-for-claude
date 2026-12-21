// Owns the plugin's external MCP client sessions: connect configured servers
// lazily, cache their tool lists, route namespaced calls back. Obsidian-facing
// (requestUrl, Platform); the protocol and transports are pure.

import { Platform, requestUrl } from "obsidian";
import { McpClientSession, type McpTransport } from "./client";
import { parseExternalToolName, sanitizeServerName, type ExternalServerTools } from "./external";
import { createHttpMcpTransport } from "./httpTransport";
import type { McpToolDef } from "./protocol";
import type { McpServerConfig } from "../types";

/** Split quoted arguments, using backslashes as escapes only before quote or delimiter characters. */
export function splitArgs(raw: string): string[] {
  const args: string[] = [];
  let current = "";
  let inToken = false;
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
      continue;
    }
    if (ch === "\\") {
      let end = i + 1;
      while (raw[end] === "\\") end++;
      const next = raw[end];
      if (next !== undefined && (next === '"' || (quote === null && (next === "'" || /\s/.test(next))))) {
        const count = end - i;
        current += "\\".repeat(Math.floor(count / 2));
        if (count % 2 !== 0) {
          current += next;
          end++;
        }
      } else {
        current += raw.slice(i, end);
      }
      i = end - 1;
      inToken = true;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      else current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        args.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }
    current += ch;
    inToken = true;
  }
  if (inToken) args.push(current);
  return args;
}

export interface ExternalMcpManagerOptions {
  /** Optional header resolver for HTTP servers (e.g., SecretStorage-backed Authorization). */
  resolveHeaders?: (config: McpServerConfig) => Record<string, string>;
  /** Optional transport factory override for testing. */
  createTransport?: (config: McpServerConfig, headers: Record<string, string>) => Promise<McpTransport>;
}

interface Connected {
  session: McpClientSession;
  /** Tool name → call. */
  tools: McpToolDef[];
  /** Sanitized server name as exposed in mcp__<name>__<tool>. */
  exposedAs: string;
}

interface GenerationToken {
  epoch: number;
  generation: number;
}

export class ExternalMcpManager {
  private connected = new Map<string, Connected>();
  private inFlight = new Map<string, { token: GenerationToken; promise: Promise<Connected | null> }>();
  private errors = new Map<string, string>();
  private generationByServer = new Map<string, number>();
  private closeEpoch = 0;

  /** `clientVersion` is the plugin version each session reports to its server. */
  constructor(
    private configs: () => McpServerConfig[],
    private clientVersion = "unknown",
    private options: ExternalMcpManagerOptions = {},
  ) {}

  private tokenFor(key: string): GenerationToken {
    return { epoch: this.closeEpoch, generation: this.generationByServer.get(key) ?? 0 };
  }

  private bumpServer(key: string): GenerationToken {
    const generation = (this.generationByServer.get(key) ?? 0) + 1;
    this.generationByServer.set(key, generation);
    return { epoch: this.closeEpoch, generation };
  }

  private isCurrent(key: string, token: GenerationToken): boolean {
    return this.closeEpoch === token.epoch && (this.generationByServer.get(key) ?? 0) === token.generation;
  }

  /** Last connection error per server name (for the settings status line). */
  errorFor(name: string): string | undefined {
    return this.errors.get(name);
  }

  /** A keychain update can change authorization without changing the config. */
  invalidate(name: string): void {
    const key = name.trim();
    this.bumpServer(key);
    this.inFlight.delete(key);
    this.errors.delete(key);
    const cached = this.connected.get(key);
    this.connected.delete(key);
    if (cached) void cached.session.close().catch(() => {});
  }

  private async connect(config: McpServerConfig): Promise<Connected> {
    let transport: McpTransport;
    if (config.transport === "http") {
      const url = config.url.trim();
      if (!url) throw new Error("No server URL set.");
      const headers = this.options.resolveHeaders?.(config) ?? {};
      transport = this.options.createTransport
        ? await this.options.createTransport(config, headers)
        : createHttpMcpTransport(url, headers, async (req) => {
            const res = await requestUrl({ url: req.url, method: req.method, headers: req.headers, body: req.body, throw: false });
            return { status: res.status, headers: { ...res.headers }, body: res.text };
          });
    } else {
      if (Platform.isMobile) throw new Error("stdio servers run only on desktop — use an HTTP server URL on mobile.");
      const command = config.command.trim();
      if (!command) throw new Error("No server command set.");
      if (this.options.createTransport) {
        transport = await this.options.createTransport(config, {});
      } else {
        const { createStdioMcpTransport } = await import("./stdioTransport");
        transport = await createStdioMcpTransport(command, splitArgs(config.args));
      }
    }
    const session = new McpClientSession(transport, this.clientVersion);
    let tools: McpToolDef[];
    try {
      tools = await session.listTools();
    } catch (error) {
      await session.close().catch(() => {});
      throw error;
    }
    // `exposedAs` is the sanitized segment the model actually calls
    // (mcp__<exposedAs>__<tool>), so `call()` can match the parsed name back.
    return { session, tools, exposedAs: sanitizeServerName(config.name.trim()) };
  }

  private async ensure(config: McpServerConfig): Promise<Connected | null> {
    const key = config.name.trim();
    const cached = this.connected.get(key);
    if (cached) return cached;
    const existing = this.inFlight.get(key);
    if (existing) return existing.promise;

    const token = this.tokenFor(key);
    const entry: { token: GenerationToken; promise: Promise<Connected | null> } = {
      token,
      promise: Promise.resolve(null),
    };
    entry.promise = (async () => {
      try {
        const conn = await this.connect(config);
        if (!this.isCurrent(key, token)) {
          await conn.session.close().catch(() => {});
          return null;
        }
        this.connected.set(key, conn);
        this.errors.delete(key);
        return conn;
      } catch (e) {
        if (this.isCurrent(key, token)) this.errors.set(key, e instanceof Error ? e.message : String(e));
        return null;
      } finally {
        if (this.inFlight.get(key) === entry) this.inFlight.delete(key);
      }
    })();
    this.inFlight.set(key, entry);
    return entry.promise;
  }

  /** Every enabled server's tools (connecting lazily); unreachable servers are skipped. */
  async servers(): Promise<ExternalServerTools[]> {
    const out: ExternalServerTools[] = [];
    for (const config of this.configs()) {
      if (!config.enabled || !config.name.trim()) continue;
      const conn = await this.ensure(config);
      if (conn) out.push({ server: conn.exposedAs, tools: conn.tools });
    }
    return out;
  }

  /** Call an mcp__<server>__<tool> name routed back to its server. */
  async call(externalName: string, args: Record<string, unknown>): Promise<string> {
    const parsed = parseExternalToolName(externalName);
    if (!parsed) throw new Error(`Not an external MCP tool: ${externalName}`);
    for (const [key, conn] of this.connected) {
      if (key === parsed.server || conn.exposedAs === parsed.server) {
        const result = await conn.session.callTool(parsed.tool, args);
        if (result.isError) throw new Error(result.text || `Tool ${parsed.tool} failed.`);
        return result.text;
      }
    }
    throw new Error(`MCP server not connected: ${parsed.server}`);
  }

  /** One-shot settings test: connect (fresh) and report the tool count. */
  async test(config: McpServerConfig): Promise<{ ok: boolean; message: string }> {
    const key = config.name.trim();
    // A manual test is an explicit fresh connection and supersedes any lazy
    // discovery still in flight for this server without cancelling others.
    const token = this.bumpServer(key);
    try {
      const existing = this.connected.get(key);
      if (existing) await existing.session.close().catch(() => {});
      this.connected.delete(key);
      const conn = await this.connect(config);
      if (!this.isCurrent(key, token)) {
        await conn.session.close().catch(() => {});
        return { ok: false, message: "Connection test was cancelled." };
      }
      this.connected.set(key, conn);
      this.errors.delete(key);
      return { ok: true, message: `Connected — ${conn.tools.length} tool${conn.tools.length === 1 ? "" : "s"} exposed.` };
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      if (this.isCurrent(key, token)) this.errors.set(key, message);
      return { ok: false, message };
    }
  }

  /** Drop every session (settings changed servers / plugin unload). */
  async close(): Promise<void> {
    this.closeEpoch++;
    const connected = Array.from(this.connected.values());
    const pending = Array.from(this.inFlight.values(), ({ promise }) => promise);
    this.connected.clear();
    this.inFlight.clear();
    await Promise.all([
      ...connected.map((conn) => conn.session.close().catch(() => {})),
      ...pending,
    ]);
  }
}
