import { describe, it, expect } from "vitest";
import {
  handleRpc,
  validateRequest,
  ok,
  err,
  isNotification,
  RPC,
  MCP_PROTOCOL_VERSION,
  MCP_META,
  type JsonRpcRequest,
  type McpToolDef,
  type ResourceProvider,
  type PromptProvider,
} from "../src/mcp/protocol";

const tools: McpToolDef[] = [{ name: "vault_search", description: "search", inputSchema: { type: "object" } }];

function ctx(call?: (name: string, args: Record<string, unknown>) => Promise<string>) {
  return {
    serverInfo: { name: "obsidian-vault", version: "0.2.0" },
    tools,
    call: call ?? (async (_n: string, a: Record<string, unknown>) => `called with ${JSON.stringify(a)}`),
  };
}

/** A result as the wire carries it: complete, and naming the server. */
const complete = (result: object) => ({ resultType: "complete", ...result, _meta: { [MCP_META.serverInfo]: { name: "obsidian-vault", version: "0.2.0" } } });
const uncached = { ttlMs: 0, cacheScope: "private" };

describe("validateRequest", () => {
  it("rejects non-objects", () => {
    expect(validateRequest(null).error?.code).toBe(RPC.INVALID_REQUEST);
    expect(validateRequest(42).error?.code).toBe(RPC.INVALID_REQUEST);
  });
  it("rejects wrong jsonrpc version and missing method", () => {
    expect(validateRequest({ jsonrpc: "1.0", method: "x" }).error).toBeDefined();
    expect(validateRequest({ jsonrpc: "2.0" }).error).toBeDefined();
  });
  it("rejects a batch and an id that is null or not a string or number", () => {
    expect(validateRequest([{ jsonrpc: "2.0", id: 1, method: "tools/list" }]).error?.code).toBe(RPC.INVALID_REQUEST);
    expect(validateRequest({ jsonrpc: "2.0", id: null, method: "tools/list" }).error?.code).toBe(RPC.INVALID_REQUEST);
    expect(validateRequest({ jsonrpc: "2.0", id: {}, method: "tools/list" }).error?.code).toBe(RPC.INVALID_REQUEST);
  });
  it("accepts a valid request", () => {
    const { req, error } = validateRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(error).toBeUndefined();
    expect(req?.method).toBe("tools/list");
  });
});

describe("isNotification", () => {
  it("is true when id is absent", () => {
    expect(isNotification({ jsonrpc: "2.0", method: "x" } as JsonRpcRequest)).toBe(true);
    expect(isNotification({ jsonrpc: "2.0", id: 1, method: "x" })).toBe(false);
  });
});

describe("handleRpc", () => {
  it("tools/list returns the registry", async () => {
    const r = await handleRpc({ jsonrpc: "2.0", id: 2, method: "tools/list" }, ctx());
    expect(r?.result).toEqual(complete({ tools, ...uncached }));
  });

  it("tools/call invokes the handler and wraps text content", async () => {
    const r = await handleRpc({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "vault_search", arguments: { query: "x" } } }, ctx());
    expect(r?.result).toMatchObject({ isError: false, content: [{ type: "text", text: 'called with {"query":"x"}' }] });
  });

  it("tools/call reports a missing name as invalid params", async () => {
    const r = await handleRpc({ jsonrpc: "2.0", id: 4, method: "tools/call", params: {} }, ctx());
    expect(r?.error?.code).toBe(RPC.INVALID_PARAMS);
  });

  it("tools/call on an unknown tool is invalid params", async () => {
    const r = await handleRpc({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "nope" } }, ctx());
    expect(r?.error?.code).toBe(RPC.INVALID_PARAMS);
  });

  it("tool handler errors become isError content (not protocol errors)", async () => {
    const r = await handleRpc(
      { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "vault_search", arguments: {} } },
      ctx(async () => {
        throw new Error("boom");
      }),
    );
    expect(r?.result).toMatchObject({ isError: true, content: [{ type: "text", text: "boom" }] });
  });

  it("tools/call refuses arguments that violate the input schema without running the tool", async () => {
    let ran = false;
    const typed: McpToolDef[] = [{ name: "list_recent", description: "recent", inputSchema: { type: "object", properties: { limit: { type: "number" } } } }];
    const run = { ...ctx(async () => { ran = true; return "ran"; }), tools: typed };
    const wrongType = await handleRpc({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "list_recent", arguments: { limit: "mcpeval" } } }, run);
    expect(wrongType?.result).toEqual(complete({ isError: true, content: [{ type: "text", text: "Invalid arguments for list_recent: limit must be a number." }] }));
    const notAnObject = await handleRpc({ jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "list_recent", arguments: ["x"] } }, run);
    expect(notAnObject?.result).toEqual(complete({ isError: true, content: [{ type: "text", text: "Invalid arguments for list_recent: arguments must be an object." }] }));
    expect(ran).toBe(false);
  });

  it("a notification yields no response", async () => {
    const r = await handleRpc({ jsonrpc: "2.0", method: "notifications/cancelled" }, ctx());
    expect(r).toBeNull();
  });

  it("unknown methods are method-not-found", async () => {
    const r = await handleRpc({ jsonrpc: "2.0", id: 7, method: "frobnicate" }, ctx());
    expect(r?.error?.code).toBe(RPC.METHOD_NOT_FOUND);
  });
});

describe("ok/err helpers", () => {
  it("echo the request id and leave it out of an error that has none", () => {
    expect(ok(1, { a: 1 })).toEqual({ jsonrpc: "2.0", id: 1, result: { a: 1 } });
    expect(err(1, RPC.INTERNAL_ERROR, "x")).toMatchObject({ id: 1, error: { code: RPC.INTERNAL_ERROR } });
    expect(err(undefined, RPC.PARSE_ERROR, "x")).not.toHaveProperty("id");
  });
});

describe("server/discover", () => {
  it("advertises resources and prompts only when providers are wired", async () => {
    const bare = await handleRpc({ jsonrpc: "2.0", id: 1, method: "server/discover" }, ctx());
    expect(bare?.result).toMatchObject({ supportedVersions: [MCP_PROTOCOL_VERSION] });
    expect((bare?.result as { capabilities: Record<string, unknown> }).capabilities).toEqual({ tools: { listChanged: false } });
    const full = await handleRpc({ jsonrpc: "2.0", id: 1, method: "server/discover" }, { ...ctx(), resources: resourcesStub(), prompts: promptsStub() });
    expect((full?.result as { capabilities: Record<string, unknown> }).capabilities).toEqual({
      tools: { listChanged: false },
      resources: { subscribe: false, listChanged: false },
      prompts: { listChanged: false },
    });
  });
});

function resourcesStub(): ResourceProvider {
  return {
    async list(cursor) {
      if (cursor === "page2") return { resources: [{ uri: "obsidian://vault/B.md", name: "B" }] };
      return { resources: [{ uri: "obsidian://vault/A.md", name: "A", mimeType: "text/markdown" }], nextCursor: "page2" };
    },
    templates: () => [{ uriTemplate: "obsidian://vault/{path}", name: "note", mimeType: "text/markdown" }],
    async read(uri) {
      return uri === "obsidian://vault/A.md" ? { uri, mimeType: "text/markdown", text: "# A" } : null;
    },
  };
}

function promptsStub(): PromptProvider {
  return {
    async list() {
      return [{ name: "daily-rollup", title: "Daily rollup", arguments: [{ name: "focus", required: false }] }];
    },
    async get(name, args) {
      if (name !== "daily-rollup") return null;
      return { description: "Rollup", messages: [{ role: "user", content: { type: "text", text: `Roll up ${args.focus ?? "everything"}` } }] };
    },
  };
}

describe("resources", () => {
  const full = () => ({ ...ctx(), resources: resourcesStub() });

  it("lists with a cursor and pages through it", async () => {
    const first = await handleRpc({ jsonrpc: "2.0", id: 1, method: "resources/list" }, full());
    expect(first?.result).toEqual(complete({ resources: [{ uri: "obsidian://vault/A.md", name: "A", mimeType: "text/markdown" }], nextCursor: "page2", ...uncached }));
    const second = await handleRpc({ jsonrpc: "2.0", id: 2, method: "resources/list", params: { cursor: "page2" } }, full());
    expect(second?.result).toEqual(complete({ resources: [{ uri: "obsidian://vault/B.md", name: "B" }], ...uncached }));
  });

  it("lists templates", async () => {
    const r = await handleRpc({ jsonrpc: "2.0", id: 1, method: "resources/templates/list" }, full());
    expect(r?.result).toEqual(complete({ resourceTemplates: [{ uriTemplate: "obsidian://vault/{path}", name: "note", mimeType: "text/markdown" }], ...uncached }));
  });

  it("reads a resource and reports a missing one with -32602", async () => {
    const ok = await handleRpc({ jsonrpc: "2.0", id: 1, method: "resources/read", params: { uri: "obsidian://vault/A.md" } }, full());
    expect(ok?.result).toEqual(complete({ contents: [{ uri: "obsidian://vault/A.md", mimeType: "text/markdown", text: "# A" }], ...uncached }));
    const missing = await handleRpc({ jsonrpc: "2.0", id: 2, method: "resources/read", params: { uri: "obsidian://vault/Z.md" } }, full());
    expect(missing?.error).toMatchObject({ code: -32602, data: { uri: "obsidian://vault/Z.md" } });
    const bad = await handleRpc({ jsonrpc: "2.0", id: 3, method: "resources/read" }, full());
    expect(bad?.error?.code).toBe(RPC.INVALID_PARAMS);
  });

  it("answers empty when no provider is wired", async () => {
    expect((await handleRpc({ jsonrpc: "2.0", id: 1, method: "resources/list" }, ctx()))?.result).toEqual(complete({ resources: [], ...uncached }));
    expect((await handleRpc({ jsonrpc: "2.0", id: 1, method: "resources/templates/list" }, ctx()))?.result).toEqual(complete({ resourceTemplates: [], ...uncached }));
    expect((await handleRpc({ jsonrpc: "2.0", id: 1, method: "resources/read", params: { uri: "x" } }, ctx()))?.error?.code).toBe(RPC.INVALID_PARAMS);
  });
});

describe("prompts", () => {
  const full = () => ({ ...ctx(), prompts: promptsStub() });

  it("lists prompts", async () => {
    const r = await handleRpc({ jsonrpc: "2.0", id: 1, method: "prompts/list" }, full());
    expect(r?.result).toEqual(complete({ prompts: [{ name: "daily-rollup", title: "Daily rollup", arguments: [{ name: "focus", required: false }] }], ...uncached }));
  });

  it("gets a prompt with string arguments and rejects an unknown name", async () => {
    const r = await handleRpc({ jsonrpc: "2.0", id: 1, method: "prompts/get", params: { name: "daily-rollup", arguments: { focus: "meetings" } } }, full());
    expect(r?.result).toEqual(complete({ description: "Rollup", messages: [{ role: "user", content: { type: "text", text: "Roll up meetings" } }] }));
    const missing = await handleRpc({ jsonrpc: "2.0", id: 2, method: "prompts/get", params: { name: "nope" } }, full());
    expect(missing?.error?.code).toBe(RPC.INVALID_PARAMS);
    const noName = await handleRpc({ jsonrpc: "2.0", id: 3, method: "prompts/get", params: {} }, full());
    expect(noName?.error?.code).toBe(RPC.INVALID_PARAMS);
  });

  it("answers empty when no provider is wired", async () => {
    expect((await handleRpc({ jsonrpc: "2.0", id: 1, method: "prompts/list" }, ctx()))?.result).toEqual(complete({ prompts: [], ...uncached }));
  });
});
