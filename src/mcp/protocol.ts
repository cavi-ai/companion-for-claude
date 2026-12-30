// Pure JSON-RPC 2.0 + minimal MCP protocol handling. No Obsidian imports, so it
// can be unit-tested in isolation. The transport/server layer feeds raw request
// objects in and serializes the responses out.

import { isRecord } from "../records";
import { argumentError } from "./arguments";

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  /** Absent only on an error whose request id could not be read. */
  id?: string | number | null;
  result?: unknown;
  error?: JsonRpcError;
}

export interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

// Standard JSON-RPC error codes, then the codes MCP defines.
export const RPC = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  HEADER_MISMATCH: -32020,
  UNSUPPORTED_PROTOCOL_VERSION: -32022,
} as const;

/** The one MCP protocol revision the bridge and its own clients speak. */
export const MCP_PROTOCOL_VERSION = "2026-07-28";

/** Reserved `_meta` keys carrying what each request and result says about itself. */
export const MCP_META = {
  protocolVersion: "io.modelcontextprotocol/protocolVersion",
  clientCapabilities: "io.modelcontextprotocol/clientCapabilities",
  clientInfo: "io.modelcontextprotocol/clientInfo",
  serverInfo: "io.modelcontextprotocol/serverInfo",
  subscriptionId: "io.modelcontextprotocol/subscriptionId",
} as const;

/** Methods whose `Mcp-Name` header mirrors this parameter. */
export const MCP_NAME_PARAMS: Readonly<Record<string, string>> = { "tools/call": "name", "prompts/get": "name", "resources/read": "uri" };

export interface McpToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** Shape of `structuredContent` in every successful result; a tool that declares it returns a `ToolOutput`. */
  outputSchema?: Record<string, unknown>;
  /** MCP tool annotations; `readOnlyHint: true` marks a tool that never changes the vault. */
  annotations?: { readOnlyHint?: boolean };
}

/** A result a model reads as `text`, with `structured` data matching the tool's outputSchema. */
export interface ToolOutput {
  text: string;
  structured: Record<string, unknown>;
}

export type ToolResult = string | ToolOutput;

export function resultText(result: ToolResult): string {
  return typeof result === "string" ? result : result.text;
}

/** A tool handler receives validated args and returns text content. */
export type ToolHandler = (args: Record<string, unknown>) => Promise<string>;

export interface ServerInfo {
  name: string;
  version: string;
}

export interface McpResource {
  uri: string;
  name: string;
  title?: string;
  description?: string;
  mimeType?: string;
}

export interface McpResourceTemplate {
  uriTemplate: string;
  name: string;
  description?: string;
  mimeType?: string;
}

export interface McpResourceContents {
  uri: string;
  mimeType: string;
  text: string;
}

export interface ResourceProvider {
  list(cursor?: string): Promise<{ resources: McpResource[]; nextCursor?: string }>;
  templates(): McpResourceTemplate[];
  read(uri: string): Promise<McpResourceContents | null>;
}

export interface McpPromptArgument {
  name: string;
  description?: string;
  required?: boolean;
}

export interface McpPrompt {
  name: string;
  title?: string;
  description?: string;
  arguments?: McpPromptArgument[];
}

export interface McpPromptMessage {
  role: "user" | "assistant";
  content: { type: "text"; text: string };
}

export interface PromptProvider {
  list(): Promise<McpPrompt[]>;
  get(name: string, args: Record<string, string>): Promise<{ description?: string; messages: McpPromptMessage[] } | null>;
}

export function ok(id: JsonRpcRequest["id"], result: unknown): JsonRpcResponse {
  return { jsonrpc: "2.0", id: id ?? null, result };
}

export function err(id: JsonRpcRequest["id"], code: number, message: string, data?: unknown): JsonRpcResponse {
  return { jsonrpc: "2.0", ...(id === undefined || id === null ? {} : { id }), error: { code, message, data } };
}

export function isNotification(req: JsonRpcRequest): boolean {
  return req.id === undefined;
}

/** Validate the basic shape of an incoming JSON-RPC request. */
export function validateRequest(value: unknown): { req?: JsonRpcRequest; error?: JsonRpcError } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { error: { code: RPC.INVALID_REQUEST, message: "Request must be a single JSON object" } };
  }
  const v = value as Record<string, unknown>;
  if (v.jsonrpc !== "2.0") {
    return { error: { code: RPC.INVALID_REQUEST, message: "jsonrpc must be '2.0'" } };
  }
  if (typeof v.method !== "string" || v.method.length === 0) {
    return { error: { code: RPC.INVALID_REQUEST, message: "method must be a non-empty string" } };
  }
  if (v.id !== undefined && typeof v.id !== "string" && typeof v.id !== "number") {
    return { error: { code: RPC.INVALID_REQUEST, message: "id must be a string or a number" } };
  }
  return { req: v as unknown as JsonRpcRequest };
}

/** The request headers that mirror body fields, as received. */
export interface McpRequestHeaders {
  version?: string | undefined;
  method?: string | undefined;
  name?: string | undefined;
}

/** An `Mcp-Name` value, decoded from its Base64 form when it has one; null when that form is malformed. */
function decodeHeaderValue(value: string): string | null {
  const encoded = /^=\?base64\?(.*)\?=$/.exec(value)?.[1];
  if (encoded === undefined) return value;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0)));
  } catch {
    return null;
  }
}

/** Why a request's version, metadata or mirrored headers are refused, or null when it may be dispatched. */
export function requestMetadataError(req: JsonRpcRequest, headers: McpRequestHeaders): JsonRpcError | null {
  const params = isRecord(req.params) ? req.params : {};
  const meta = isRecord(params._meta) ? params._meta : {};
  const declared = meta[MCP_META.protocolVersion];
  const mismatch = (message: string): JsonRpcError => ({ code: RPC.HEADER_MISMATCH, message: `Header mismatch: ${message}` });

  if (headers.version !== undefined && typeof declared === "string" && headers.version !== declared) {
    return mismatch(`MCP-Protocol-Version header value '${headers.version}' does not match _meta value '${declared}'`);
  }
  // An `initialize` request names its version in params instead of `_meta`.
  const requested = declared ?? headers.version ?? (req.method === "initialize" ? params.protocolVersion : undefined);
  if (typeof requested === "string" && requested !== MCP_PROTOCOL_VERSION) {
    return { code: RPC.UNSUPPORTED_PROTOCOL_VERSION, message: "Unsupported protocol version", data: { supported: [MCP_PROTOCOL_VERSION], requested } };
  }
  if (isNotification(req)) return null;
  if (headers.version === undefined) return mismatch(`MCP-Protocol-Version header is required; this server supports ${MCP_PROTOCOL_VERSION}`);
  if (typeof declared !== "string") return { code: RPC.INVALID_PARAMS, message: `_meta requires a string '${MCP_META.protocolVersion}'` };
  if (!isRecord(meta[MCP_META.clientCapabilities])) return { code: RPC.INVALID_PARAMS, message: `_meta requires an object '${MCP_META.clientCapabilities}'` };
  if (headers.method !== req.method) return mismatch(`Mcp-Method header value '${headers.method ?? ""}' does not match body value '${req.method}'`);
  const nameParam = MCP_NAME_PARAMS[req.method];
  const name = nameParam === undefined ? undefined : params[nameParam];
  if (typeof name === "string" && (headers.name === undefined || decodeHeaderValue(headers.name) !== name)) {
    return mismatch(`Mcp-Name header value '${headers.name ?? ""}' does not match body value '${name}'`);
  }
  return null;
}

/** Lists follow the vault and settings, so a client may not reuse one without asking again. */
const UNCACHED = { ttlMs: 0, cacheScope: "private" } as const;

/**
 * Dispatch a validated MCP request against the supplied tool registry.
 * The transport has already checked it with `requestMetadataError`.
 * Returns null for notifications, which get no response.
 */
export async function handleRpc(
  req: JsonRpcRequest,
  ctx: {
    serverInfo: ServerInfo;
    tools: McpToolDef[];
    call: (name: string, args: Record<string, unknown>) => Promise<ToolResult>;
    resources?: ResourceProvider;
    prompts?: PromptProvider;
  },
): Promise<JsonRpcResponse | null> {
  if (isNotification(req)) return null;
  const complete = (result: object): JsonRpcResponse =>
    ok(req.id, { resultType: "complete", ...result, _meta: { [MCP_META.serverInfo]: ctx.serverInfo } });

  switch (req.method) {
    case "server/discover":
      return complete({
        supportedVersions: [MCP_PROTOCOL_VERSION],
        capabilities: {
          tools: { listChanged: false },
          ...(ctx.resources ? { resources: { subscribe: false, listChanged: false } } : {}),
          ...(ctx.prompts ? { prompts: { listChanged: false } } : {}),
        },
        ...UNCACHED,
      });

    case "tools/list":
      return complete({ tools: ctx.tools, ...UNCACHED });

    case "tools/call": {
      const params = (req.params ?? {}) as { name?: unknown; arguments?: unknown };
      if (typeof params.name !== "string") {
        return err(req.id, RPC.INVALID_PARAMS, "tools/call requires a string 'name'");
      }
      const def = ctx.tools.find((t) => t.name === params.name);
      if (!def) {
        return err(req.id, RPC.INVALID_PARAMS, `Unknown tool: ${params.name}`);
      }
      const given = params.arguments ?? {};
      const invalid = typeof given !== "object" || given === null || Array.isArray(given)
        ? "arguments must be an object"
        : argumentError(def.inputSchema, given as Record<string, unknown>);
      // Refused as a tool error so the model reads which argument to fix.
      if (invalid) return complete({ content: [{ type: "text", text: `Invalid arguments for ${params.name}: ${invalid}.` }], isError: true });
      const args = given as Record<string, unknown>;
      try {
        const result = await ctx.call(params.name, args);
        const structured = typeof result === "string" ? undefined : result.structured;
        return complete({ content: [{ type: "text", text: resultText(result) }], ...(structured ? { structuredContent: structured } : {}), isError: false });
      } catch (e) {
        // Tool errors are reported as content with isError, per MCP convention.
        return complete({ content: [{ type: "text", text: e instanceof Error ? e.message : String(e) }], isError: true });
      }
    }

    case "resources/list": {
      if (!ctx.resources) return complete({ resources: [], ...UNCACHED });
      const params = (req.params ?? {}) as { cursor?: unknown };
      const page = await ctx.resources.list(typeof params.cursor === "string" ? params.cursor : undefined);
      return complete({ resources: page.resources, ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}), ...UNCACHED });
    }

    case "resources/templates/list":
      return complete({ resourceTemplates: ctx.resources?.templates() ?? [], ...UNCACHED });

    case "resources/read": {
      const params = (req.params ?? {}) as { uri?: unknown };
      if (typeof params.uri !== "string") return err(req.id, RPC.INVALID_PARAMS, "resources/read requires a string 'uri'");
      const contents = ctx.resources ? await ctx.resources.read(params.uri) : null;
      if (!contents) return err(req.id, RPC.INVALID_PARAMS, `Resource not found: ${params.uri}`, { uri: params.uri });
      return complete({ contents: [contents], ...UNCACHED });
    }

    case "prompts/list":
      return complete({ prompts: ctx.prompts ? await ctx.prompts.list() : [], ...UNCACHED });

    case "prompts/get": {
      const params = (req.params ?? {}) as { name?: unknown; arguments?: unknown };
      if (typeof params.name !== "string") return err(req.id, RPC.INVALID_PARAMS, "prompts/get requires a string 'name'");
      const args: Record<string, string> = {};
      if (params.arguments && typeof params.arguments === "object") {
        for (const [k, v] of Object.entries(params.arguments as Record<string, unknown>)) if (typeof v === "string") args[k] = v;
      }
      const prompt = ctx.prompts ? await ctx.prompts.get(params.name, args) : null;
      if (!prompt) return err(req.id, RPC.INVALID_PARAMS, `Unknown prompt: ${params.name}`);
      return complete(prompt);
    }

    default:
      return err(req.id, RPC.METHOD_NOT_FOUND, `Method not found: ${req.method}. This server supports protocol version ${MCP_PROTOCOL_VERSION}.`);
  }
}
