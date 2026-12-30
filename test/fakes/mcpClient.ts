import { MCP_META, MCP_NAME_PARAMS, MCP_PROTOCOL_VERSION } from "../../src/mcp/protocol";

/** The `_meta` every request to the bridge carries. */
export const REQUEST_META = {
  [MCP_META.protocolVersion]: MCP_PROTOCOL_VERSION,
  [MCP_META.clientInfo]: { name: "test-client", version: "1.0.0" },
  [MCP_META.clientCapabilities]: {},
};

/** One JSON-RPC request with its `_meta`. */
export function mcpMessage(id: string | number, method: string, params: Record<string, unknown> = {}) {
  return { jsonrpc: "2.0", id, method, params: { ...params, _meta: REQUEST_META } };
}

/** The `fetch` options that POST one request to the bridge, with the headers that mirror its body. */
export function mcpPost(token: string | null, id: string | number, method: string, params: Record<string, unknown> = {}): { method: string; headers: Record<string, string>; body: string } {
  const name = params[MCP_NAME_PARAMS[method] ?? ""];
  return {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(token === null ? {} : { authorization: `Bearer ${token}` }),
      "mcp-protocol-version": MCP_PROTOCOL_VERSION,
      "mcp-method": method,
      ...(typeof name === "string" ? { "mcp-name": name } : {}),
    },
    body: JSON.stringify(mcpMessage(id, method, params)),
  };
}
