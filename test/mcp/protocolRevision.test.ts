import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { App } from "obsidian";
import { McpHttpServer } from "../../src/mcp/server";
import { VaultTools } from "../../src/mcp/vaultTools";

const TOKEN = "revision-test-token";
const VERSION = "2026-07-28";
const META = {
  "io.modelcontextprotocol/protocolVersion": VERSION,
  "io.modelcontextprotocol/clientInfo": { name: "revision-test", version: "1.0.0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

interface Reply {
  status: number;
  headers: Headers;
  json: { id?: number; result?: Record<string, any>; error?: { code: number; message: string; data?: unknown } };
}

let server: McpHttpServer;
let url = "";

beforeAll(async () => {
  const app = new App();
  app.vault.seed("Notes/Heron.md", "Herons wade at dawn.");
  server = new McpHttpServer(
    {
      port: 0,
      token: TOKEN,
      serverInfo: { name: "obsidian-vault", version: "1.0.0" },
      resources: {
        list: async () => ({ resources: [] }),
        templates: () => [],
        read: async (uri) => (uri === "obsidian://vault/Größe.md" ? { uri, mimeType: "text/markdown", text: "# Größe" } : null),
      },
    },
    new VaultTools(app as never, { allowWrites: false, defaultFolder: "Claude" }),
  );
  await server.start();
  url = `http://127.0.0.1:${server.address()!.port}/mcp`;
});

afterAll(async () => { await server.stop(); });

async function send(body: unknown, headers: Record<string, string>): Promise<Reply> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${TOKEN}`, ...headers },
    body: JSON.stringify(body),
  });
  return { status: res.status, headers: res.headers, json: (await res.json()) as Reply["json"] };
}

const message = (method: string, params: Record<string, unknown> = {}, meta: Record<string, unknown> = META) =>
  ({ jsonrpc: "2.0", id: 7, method, params: { ...params, _meta: meta } });
const headersFor = (method: string, name?: string) =>
  ({ "mcp-protocol-version": VERSION, "mcp-method": method, ...(name === undefined ? {} : { "mcp-name": name }) });

describe("MCP bridge at protocol revision 2026-07-28", () => {
  it("serves server/discover, tools/list and tools/call without a handshake or session", async () => {
    const discover = await send(message("server/discover"), headersFor("server/discover"));
    expect(discover.status).toBe(200);
    expect(discover.json.result).toEqual({
      resultType: "complete",
      supportedVersions: [VERSION],
      capabilities: { tools: { listChanged: false }, resources: { subscribe: false, listChanged: false } },
      ttlMs: 0,
      cacheScope: "private",
      _meta: { "io.modelcontextprotocol/serverInfo": { name: "obsidian-vault", version: "1.0.0" } },
    });
    expect(discover.headers.get("mcp-session-id")).toBeNull();

    const list = await send(message("tools/list"), headersFor("tools/list"));
    expect(list.status).toBe(200);
    expect(list.json.result).toMatchObject({ resultType: "complete", ttlMs: 0, cacheScope: "private" });
    expect(list.json.result!.tools.map((tool: { name: string }) => tool.name)).toContain("note_read");

    const call = await send(message("tools/call", { name: "note_read", arguments: { path: "Notes/Heron.md" } }), headersFor("tools/call", "note_read"));
    expect(call.status).toBe(200);
    expect(call.json.result).toMatchObject({ resultType: "complete", isError: false, content: [{ type: "text", text: "Herons wade at dawn." }] });
  });

  it.each(["2025-11-25", "2025-06-18", "2024-11-05"])("rejects an initialize request for %s and names the served revision", async (requested) => {
    const body = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: requested, capabilities: {}, clientInfo: { name: "c", version: "1" } } };
    const reply = await send(body, {});
    expect(reply.status).toBe(400);
    expect(reply.json).toEqual({
      jsonrpc: "2.0",
      id: 1,
      error: { code: -32022, message: "Unsupported protocol version", data: { supported: [VERSION], requested } },
    });
    expect(reply.headers.get("mcp-session-id")).toBeNull();
  });

  it("does not implement initialize for a client on the served revision", async () => {
    const reply = await send(message("initialize"), headersFor("initialize"));
    expect(reply.status).toBe(404);
    expect(reply.json.error).toMatchObject({ code: -32601, message: expect.stringContaining(VERSION) });
  });

  it("rejects another protocol version in the header, in _meta, or both", async () => {
    const other = { ...META, "io.modelcontextprotocol/protocolVersion": "1999-01-01" };
    const both = await send(message("tools/list", {}, other), { ...headersFor("tools/list"), "mcp-protocol-version": "1999-01-01" });
    expect(both.status).toBe(400);
    expect(both.json.error).toMatchObject({ code: -32022, data: { supported: [VERSION], requested: "1999-01-01" } });
    const headerOnly = await send({ jsonrpc: "2.0", id: 7, method: "tools/list" }, { "mcp-protocol-version": "2025-06-18" });
    expect(headerOnly.status).toBe(400);
    expect(headerOnly.json.error).toMatchObject({ code: -32022, data: { supported: [VERSION], requested: "2025-06-18" } });
    const mismatch = await send(message("tools/list", {}, other), headersFor("tools/list"));
    expect(mismatch.status).toBe(400);
    expect(mismatch.json.error?.code).toBe(-32020);
  });

  it.each<{ label: string; headers: Record<string, string> }>([
    { label: "a missing MCP-Protocol-Version", headers: { "mcp-method": "tools/call", "mcp-name": "note_read" } },
    { label: "a missing Mcp-Method", headers: { "mcp-protocol-version": VERSION, "mcp-name": "note_read" } },
    { label: "a different Mcp-Method", headers: headersFor("tools/list", "note_read") },
    { label: "a missing Mcp-Name", headers: headersFor("tools/call") },
    { label: "a different Mcp-Name", headers: headersFor("tools/call", "vault_search") },
    { label: "an undecodable Mcp-Name", headers: headersFor("tools/call", "=?base64?%%%?=") },
  ])("rejects $label header with HeaderMismatch", async ({ headers }) => {
    const reply = await send(message("tools/call", { name: "note_read", arguments: { path: "Notes/Heron.md" } }), headers);
    expect(reply.status).toBe(400);
    expect(reply.json).toMatchObject({ id: 7, error: { code: -32020 } });
  });

  it.each(["io.modelcontextprotocol/protocolVersion", "io.modelcontextprotocol/clientCapabilities"])("rejects a request whose _meta lacks %s", async (key) => {
    const { [key as keyof typeof META]: _dropped, ...meta } = META;
    const reply = await send(message("tools/list", {}, meta), headersFor("tools/list"));
    expect(reply.status).toBe(400);
    expect(reply.json.error).toMatchObject({ code: -32602, message: expect.stringContaining(key) });
  });

  it("decodes a Base64 Mcp-Name before comparing it", async () => {
    const uri = "obsidian://vault/Größe.md";
    const encoded = `=?base64?${Buffer.from(uri, "utf8").toString("base64")}?=`;
    const reply = await send(message("resources/read", { uri }), headersFor("resources/read", encoded));
    expect(reply.status).toBe(200);
    expect(reply.json.result).toMatchObject({ resultType: "complete", ttlMs: 0, cacheScope: "private", contents: [{ uri, text: "# Größe" }] });
  });

  it("answers 404 for methods outside the revision", async () => {
    for (const method of ["ping", "logging/setLevel", "resources/subscribe"]) {
      const reply = await send(message(method), headersFor(method));
      expect(reply.status, method).toBe(404);
      expect(reply.json.error?.code, method).toBe(-32601);
    }
  });

  it("ignores a session header and never mints one", async () => {
    const reply = await send(message("tools/list"), { ...headersFor("tools/list"), "mcp-session-id": "00000000-0000-4000-8000-000000000000" });
    expect(reply.status).toBe(200);
    expect(reply.headers.get("mcp-session-id")).toBeNull();
  });

  it.each(["GET", "DELETE"])("answers %s with 405", async (method) => {
    const res = await fetch(url, { method, headers: { authorization: `Bearer ${TOKEN}`, "mcp-session-id": "s1" } });
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("POST, OPTIONS");
  });

  it("rejects a batch and a null id as invalid requests", async () => {
    for (const body of [[message("tools/list")], { ...message("tools/list"), id: null }]) {
      const reply = await send(body, headersFor("tools/list"));
      expect(reply.status).toBe(400);
      expect(reply.json.error?.code).toBe(-32600);
      expect(reply.json).not.toHaveProperty("id");
    }
  });

  it("reports an unknown tool and a missing resource as invalid params", async () => {
    const tool = await send(message("tools/call", { name: "nope" }), headersFor("tools/call", "nope"));
    expect(tool.json.error).toMatchObject({ code: -32602, message: "Unknown tool: nope" });
    const uri = "obsidian://vault/Missing.md";
    const resource = await send(message("resources/read", { uri }), headersFor("resources/read", uri));
    expect(resource.json.error).toMatchObject({ code: -32602, data: { uri } });
  });
});
