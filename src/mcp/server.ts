import { handleRpc, requestMetadataError, validateRequest, err, RPC, type JsonRpcResponse, type McpRequestHeaders, type ServerInfo, type McpToolDef, type ResourceProvider, type PromptProvider, type ToolResult } from "./protocol";
import { isRecord } from "../records";

/** What the bridge serves: VaultTools, or a facade over it. */
export interface ToolRegistry {
  definitions(): McpToolDef[];
  call(name: string, args: Record<string, unknown>): Promise<string>;
  /** The full result; a registry whose definitions declare an outputSchema must provide it. */
  output?(name: string, args: Record<string, unknown>): Promise<ToolResult>;
}

// The MCP server is desktop-only and reached via a guarded dynamic import (see
// main.ts). Its `http` types are inline `import("http")` references (erased at
// build) and `createServer` is loaded at runtime via Electron's `window.require`,
// so the bundle never statically imports a Node builtin — keeping the plugin
// loadable on mobile.
type Server = import("http").Server;
type IncomingMessage = import("http").IncomingMessage;
type ServerResponse = import("http").ServerResponse;

export interface McpServerConfig {
  port: number;
  /** Bearer token required on every request. */
  token: string;
  serverInfo: ServerInfo;
  resources?: ResourceProvider;
  prompts?: PromptProvider;
}

export type LogFn = (level: "info" | "error", message: string) => void;

const MAX_BODY_BYTES = 5 * 1024 * 1024;

class BodyTooLargeError extends Error {
  readonly maxBytes: number;
  constructor(maxBytes: number = MAX_BODY_BYTES) {
    super(`Request body exceeds ${maxBytes} byte limit.`);
    this.name = "BodyTooLargeError";
    this.maxBytes = maxBytes;
  }
}

/**
 * A minimal MCP "Streamable HTTP" server bound to localhost. Accepts JSON-RPC
 * over POST /mcp and returns JSON responses. Designed for local clients
 * (Claude Code via http transport, Claude Desktop via mcp-remote).
 */
export class McpHttpServer {
  private server: Server | null = null;
  private starting: Promise<void> | null = null;
  private stopRequested = false;
  private activeRequests = 0;
  private handledRequests = 0;

  constructor(
    private config: McpServerConfig,
    private tools: ToolRegistry,
    private log: LogFn = () => {},
  ) {}

  isRunning(): boolean {
    return this.server !== null;
  }

  /**
   * The actual bound port, or null when not listening. When `config.port` is 0
   * the OS assigns an ephemeral port; this is how callers (and tests) discover
   * it.
   */
  address(): { port: number } | null {
    const a = this.server?.address();
    return a && typeof a === "object" ? { port: a.port } : null;
  }

  stats(): { activeRequests: number; handledRequests: number } {
    return { activeRequests: this.activeRequests, handledRequests: this.handledRequests };
  }

  async start(): Promise<void> {
    if (this.server) return;
    if (this.starting) return this.starting;
    if (!this.config.token.trim()) {
      throw new Error("MCP server requires a non-empty bearer token.");
    }
    this.stopRequested = false;
    const starting = new Promise<void>((resolve, reject) => {
      const http = (window as { require: (m: string) => typeof import("http") }).require("http");
      const server = http.createServer((req, res) => void this.onRequest(req, res));
      server.on("error", (e) => {
        this.server = null;
        reject(e instanceof Error ? e : new Error(String(e)));
      });
      // Bind to loopback only — never expose the vault on the network.
      server.listen(this.config.port, "127.0.0.1", () => {
        if (this.stopRequested) {
          server.close(() => {
            this.log("info", "MCP server stopped");
            resolve();
          });
          return;
        }
        this.server = server;
        this.log("info", `MCP server listening on http://127.0.0.1:${this.config.port}/mcp`);
        resolve();
      });
    });
    this.starting = starting;
    try {
      await starting;
    } finally {
      if (this.starting === starting) this.starting = null;
    }
  }

  async stop(): Promise<void> {
    this.stopRequested = true;
    if (this.starting) await this.starting.catch(() => {});
    const s = this.server;
    if (!s) {
      this.stopRequested = false;
      return;
    }
    this.server = null;
    await new Promise<void>((resolve) => s.close(() => resolve()));
    this.stopRequested = false;
    this.log("info", "MCP server stopped");
  }

  private setCors(res: ServerResponse, origin: string): void {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Headers", "content-type, authorization, mcp-protocol-version, mcp-method, mcp-name");
    res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  }

  private authorized(req: IncomingMessage): boolean {
    const header = req.headers["authorization"] as string | string[] | undefined;
    const bearer = Array.isArray(header) ? header[0] : header;
    if (!bearer) return false;
    return timingSafeEqualStr(bearer, `Bearer ${this.config.token.trim()}`);
  }

  private async onRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    this.activeRequests++;
    this.handledRequests++;
    let counted = true;
    const release = () => {
      if (!counted) return;
      counted = false;
      this.activeRequests = Math.max(0, this.activeRequests - 1);
    };
    res.once("finish", release);
    res.once("close", release);

    // Native clients send no Origin and need no CORS; browsers get it only from loopback pages.
    const origin = headerValue(req, "origin");
    if (origin !== undefined) {
      if (!isLoopbackOrigin(origin)) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Forbidden: origin not allowed." }));
        return;
      }
      this.setCors(res, origin);
    }

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    // Defense-in-depth against DNS rebinding: a browser page on some attacker
    // domain that resolves to 127.0.0.1 would carry that domain as Host. Only
    // accept loopback Host values (real clients send 127.0.0.1/localhost).
    if (!isLoopbackHost(req.headers.host)) {
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Forbidden: non-loopback Host." }));
      return;
    }

    let pathname: string;
    try {
      pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    } catch (e) {
      console.debug("Claude Companion: MCP server URL parse failed", e);
      pathname = "/";
    }
    if (pathname !== "/mcp") {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Not found. Use POST /mcp." }));
      return;
    }

    if (!this.authorized(req)) {
      res.writeHead(401, {
        "content-type": "application/json",
        "www-authenticate": 'Bearer realm="obsidian-vault"',
      });
      res.end(JSON.stringify({ error: "Unauthorized: missing or invalid bearer token." }));
      return;
    }

    if (req.method !== "POST") {
      res.writeHead(405, { "content-type": "application/json", allow: "POST, OPTIONS" });
      res.end(JSON.stringify({ error: "Method not allowed" }));
      return;
    }

    let body: string;
    try {
      body = await readBody(req);
    } catch (e) {
      if (res.writableEnded || res.destroyed) return;
      if (e instanceof BodyTooLargeError) {
        res.writeHead(413, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Payload too large" }));
        return;
      }
      this.send(res, 400, err(undefined, RPC.PARSE_ERROR, "Could not read request body"));
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      this.send(res, 400, err(undefined, RPC.PARSE_ERROR, "Invalid JSON"));
      return;
    }

    const { status, response } = await this.dispatch(parsed, {
      version: headerValue(req, "mcp-protocol-version"),
      method: headerValue(req, "mcp-method"),
      name: headerValue(req, "mcp-name"),
    });
    if (response === null) {
      res.writeHead(202); // notification accepted, no body
      res.end();
      return;
    }
    this.send(res, status, response);
  }

  /** The reply and its HTTP status; a null response is an accepted notification. */
  private async dispatch(value: unknown, headers: McpRequestHeaders): Promise<{ status: number; response: JsonRpcResponse | null }> {
    const { req, error } = validateRequest(value);
    if (error || !req) return { status: 400, response: err(readableId(value), error?.code ?? RPC.INVALID_REQUEST, error?.message ?? "Invalid request") };
    const refused = requestMetadataError(req, headers);
    if (refused) return { status: 400, response: err(req.id, refused.code, refused.message, refused.data) };
    try {
      const response = await handleRpc(req, {
        serverInfo: this.config.serverInfo,
        tools: this.tools.definitions(),
        ...(this.config.resources ? { resources: this.config.resources } : {}),
        ...(this.config.prompts ? { prompts: this.config.prompts } : {}),
        call: (name, args) => (this.tools.output ? this.tools.output(name, args) : this.tools.call(name, args)),
      });
      return { status: response?.error?.code === RPC.METHOD_NOT_FOUND ? 404 : 200, response };
    } catch (e) {
      // Log the detail server-side; return a generic message so an unexpected
      // exception can't leak filesystem/internal detail to the client.
      this.log("error", `RPC error: ${e instanceof Error ? e.message : String(e)}`);
      return { status: 200, response: err(req.id, RPC.INTERNAL_ERROR, "Internal server error.") };
    }
  }

  private send(res: ServerResponse, status: number, payload: JsonRpcResponse): void {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(payload));
  }
}

/** Constant-time string compare (equal-length). Length differences short-circuit
 *  — the token's length is not secret — but content never leaks via `===` timing. */
function timingSafeEqualStr(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** The id of a refused message, when it has a usable one. */
function readableId(value: unknown): string | number | undefined {
  const id = isRecord(value) ? value.id : undefined;
  return typeof id === "string" || typeof id === "number" ? id : undefined;
}

function headerValue(req: IncomingMessage, name: string): string | undefined {
  const v = req.headers[name];
  return Array.isArray(v) ? v[0] : v;
}

/** True only for loopback Host header values (strips port and IPv6 brackets). */
function isLoopbackHost(host: string | undefined): boolean {
  if (!host) return false;
  const name = host
    .replace(/:\d+$/, "")
    .replace(/^\[|\]$/g, "")
    .toLowerCase();
  return name === "127.0.0.1" || name === "localhost" || name === "::1";
}

/** True only for http(s) origins whose host is exactly localhost, 127.0.0.1 or [::1]. */
function isLoopbackOrigin(origin: string): boolean {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  // A real Origin is scheme://host[:port] with no path, so it equals its own normalization.
  if (url.origin !== origin) return false;
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  return url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = "";
    let size = 0;
    let settled = false;

    const cleanup = (): void => {
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.off("aborted", onAborted);
    };

    const finishResolve = (value: string): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };

    const finishReject = (error: Error): void => {
      if (settled) return;
      settled = true;
      data = "";
      cleanup();
      reject(error);
    };

    const onData = (chunk: Buffer): void => {
      if (settled) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        finishReject(new BodyTooLargeError(MAX_BODY_BYTES));
        // Keep a no-op error listener attached while draining so a mid-drain socket error cannot crash.
        req.on("error", () => {});
        req.resume();
        return;
      }
      data += chunk.toString("utf8");
    };

    const onEnd = (): void => finishResolve(data);
    const onError = (e: Error): void => finishReject(e);
    const onAborted = (): void => finishReject(new Error("Request aborted"));

    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("aborted", onAborted);
  });
}
