// End-to-end test of the MCP bridge over a real HTTP socket: boots the actual
// McpHttpServer, wires it to VaultTools backed by an in-memory vault (the
// "obsidian" import is aliased to test/fakes/obsidian.ts), and drives the real
// JSON-RPC discovery + tool calls with fetch — exactly as Claude Code / Claude
// Desktop would over the http transport.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { App } from "obsidian";
import { McpHttpServer } from "../src/mcp/server";
import { VaultTools } from "../src/mcp/vaultTools";
import { RPC } from "../src/mcp/protocol";
import { mcpPost } from "./fakes/mcpClient";

const TOKEN = "test-secret-token";

let app: App;
let server: McpHttpServer;
let base: string;

beforeAll(async () => {
  app = new App();
  // Seed a small vault.
  app.vault.seed("Notes/Welcome.md", "# Welcome\nThis vault talks about pelican migration patterns.", { tags: ["intro"] });
  app.vault.seed("Notes/Other.md", "Unrelated content about databases.", { mtime: Date.now() - 60_000 });

  const tools = new VaultTools(app as never, { allowWrites: true, defaultFolder: "Claude" });
  server = new McpHttpServer(
    {
      port: 0,
      token: TOKEN,
      serverInfo: { name: "obsidian-vault", version: "0.4.0" },
      resources: {
        list: async () => ({ resources: [{ uri: "obsidian://vault/Notes/Welcome.md", name: "Welcome", mimeType: "text/markdown" }] }),
        templates: () => [],
        read: async () => null,
      },
      prompts: { list: async () => [{ name: "seeded" }], get: async () => null },
    },
    tools,
  );
  await server.start();
  const addr = server.address();
  if (!addr) throw new Error("server did not bind");
  base = `http://127.0.0.1:${addr.port}/mcp`;
});

afterAll(async () => {
  await server.stop();
});

/** POST one request with the bearer token (unless overridden). */
async function rpc(method: string, params: Record<string, unknown> = {}, opts: { token?: string | null; id?: number } = {}): Promise<Response> {
  return fetch(base, mcpPost(opts.token === undefined ? TOKEN : opts.token, opts.id ?? 1, method, params));
}

async function call(name: string, args: Record<string, unknown>): Promise<{ text?: string; isError?: boolean; error?: { code: number } }> {
  const res = await rpc("tools/call", { name, arguments: args });
  const json = (await res.json()) as { result?: { content?: Array<{ text: string }>; isError?: boolean }; error?: { code: number } };
  return { text: json.result?.content?.[0]?.text, isError: json.result?.isError, error: json.error };
}

describe("MCP bridge — transport & auth", () => {
  it("rejects requests without a bearer token (401)", async () => {
    const res = await rpc("tools/list", {}, { token: null });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe('Bearer realm="obsidian-vault"');
  });

  it("rejects a wrong bearer token (401)", async () => {
    const res = await rpc("tools/list", {}, { token: "nope" });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe('Bearer realm="obsidian-vault"');
  });

  it("refuses to start without a bearer token", async () => {
    const app2 = new App();
    const tools = new VaultTools(app2 as never, { allowWrites: false, defaultFolder: "Claude" });
    const tokenless = new McpHttpServer({ port: 0, token: "", serverInfo: { name: "obsidian-vault", version: "0.4.0" } }, tools);
    await expect(tokenless.start()).rejects.toThrow(/token/i);
  });

  it("answers a CORS preflight from a loopback origin with 204", async () => {
    const res = await fetch(base, { method: "OPTIONS", headers: { origin: "http://localhost:3000" } });
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-methods")).toContain("POST");
  });

  it("404s for non-/mcp paths", async () => {
    const res = await fetch(base.replace("/mcp", "/elsewhere"), {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: "{}",
    });
    expect(res.status).toBe(404);
  });

  it("does not treat an /mcp-prefixed path as the MCP endpoint", async () => {
    const res = await fetch(`${base}-other`, mcpPost(TOKEN, 1, "tools/list"));
    expect(res.status).toBe(404);
  });

  it("reports a JSON parse error per JSON-RPC", async () => {
    const res = await fetch(base, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: "{ not json",
    });
    expect(res.status).toBe(400);
    const json = (await res.json()) as { error?: { code: number } };
    expect(json.error?.code).toBe(RPC.PARSE_ERROR);
  });
});

describe("MCP bridge — discovery", () => {
  it("accepts a notification with 202 and no body", async () => {
    const res = await fetch(base, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } }),
    });
    expect(res.status).toBe(202);
    expect(await res.text()).toBe("");
  });

  it("never runs a tool for a message without an id", async () => {
    const { headers, body } = mcpPost(TOKEN, 1, "tools/call", { name: "note_append", arguments: { path: "Notes/Other.md", content: "from a notification" } });
    const { id: _id, ...notification } = JSON.parse(body) as Record<string, unknown>;
    const res = await fetch(base, { method: "POST", headers, body: JSON.stringify(notification) });
    expect(res.status).toBe(202);
    expect((await call("note_read", { path: "Notes/Other.md" })).text).not.toContain("from a notification");
  });

  it("lists vault tools including write tools when writes are allowed", async () => {
    const res = await rpc("tools/list");
    const json = (await res.json()) as { result: { tools: Array<{ name: string }> } };
    const names = json.result.tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(["vault_search", "note_read", "list_recent", "vault_tags", "note_create", "note_append"]));
  });

  it("tracks handled requests for the status UI", async () => {
    const before = server.stats();
    const res = await rpc("tools/list");
    const json = (await res.json()) as { result: { tools: Array<{ name: string }> } };
    expect(json.result.tools.length).toBeGreaterThan(0);
    const after = server.stats();
    expect(after.handledRequests).toBeGreaterThan(before.handledRequests);
    expect(after.activeRequests).toBe(0);
  });
});

describe("MCP bridge — structured results", () => {
  async function structured(name: string, args: Record<string, unknown>): Promise<{ text: string; structuredContent: unknown }> {
    const res = await rpc("tools/call", { name, arguments: args });
    const json = (await res.json()) as { result: { content: Array<{ text: string }>; structuredContent?: unknown } };
    return { text: json.result.content[0]?.text ?? "", structuredContent: json.result.structuredContent };
  }

  it("declares an outputSchema on every read tool", async () => {
    const res = await rpc("tools/list");
    const json = (await res.json()) as { result: { tools: Array<{ name: string; outputSchema?: unknown; annotations?: { readOnlyHint?: boolean } }> } };
    const reads = json.result.tools.filter((tool) => tool.annotations?.readOnlyHint);
    expect(reads.map((tool) => tool.name)).toEqual(expect.arrayContaining(["vault_search", "note_read", "list_recent", "research_audit"]));
    for (const tool of reads) expect(tool.outputSchema, tool.name).toMatchObject({ type: "object" });
  });

  it("returns structuredContent beside the text a model reads", async () => {
    const read = await structured("note_read", { path: "Notes/Welcome.md" });
    expect(read.structuredContent).toEqual({ path: "Notes/Welcome.md", content: read.text });
    const titles = await structured("list_titles", {});
    expect(titles.structuredContent).toEqual({ notes: [{ path: "Notes/Other.md", title: "Other" }, { path: "Notes/Welcome.md", title: "Welcome" }] });
    const search = await structured("vault_search", { query: "pelican migration" });
    expect(search.structuredContent).toMatchObject({ mode: "keyword", results: [expect.objectContaining({ path: "Notes/Welcome.md" })] });
    const none = await structured("get_backlinks", { path: "Notes/Welcome.md" });
    expect(none.structuredContent).toEqual({ path: "Notes/Welcome.md", backlinks: [] });
  });
});

describe("MCP bridge — vault tools over the wire", () => {
  it("vault_search finds the seeded note by keyword", async () => {
    const r = await call("vault_search", { query: "pelican migration" });
    expect(r.isError).toBe(false);
    expect(r.text).toContain("Notes/Welcome.md");
  });

  it("note_read returns the full note content", async () => {
    const r = await call("note_read", { path: "Notes/Welcome.md" });
    expect(r.text).toContain("pelican migration patterns");
  });

  it("note_read on a missing path surfaces a tool error (not a transport error)", async () => {
    const r = await call("note_read", { path: "Nope/Missing.md" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("not found");
  });

  it("note_append writes through and is observable via note_read (round trip)", async () => {
    const append = await call("note_append", { path: "Notes/Welcome.md", content: "- [x] Tracked task" });
    expect(append.isError).toBe(false);
    const read = await call("note_read", { path: "Notes/Welcome.md" });
    expect(read.text).toContain("- [x] Tracked task");
  });

  it("list_recent orders by modified time (most recent first)", async () => {
    const r = await call("list_recent", { limit: 5 });
    const lines = (r.text ?? "").split("\n");
    expect(lines[0]).toContain("Notes/Welcome.md");
  });

  it.each(["research_unadvertised_unknown", "research_outline_create"])("rejects %s, which it does not list, as invalid params", async (name) => {
    const listed = (await (await rpc("tools/list")).json()) as { result: { tools: Array<{ name: string }> } };
    expect(listed.result.tools.map((tool) => tool.name)).not.toContain(name);
    expect((await call(name, {})).error?.code).toBe(RPC.INVALID_PARAMS);
  });
});

describe("MCP bridge — write gating", () => {
  it("hides and refuses write tools when allowWrites is false", async () => {
    const app2 = new App();
    app2.vault.seed("A.md", "hello");
    const ro = new VaultTools(app2 as never, { allowWrites: false, defaultFolder: "Claude" });
    const s2 = new McpHttpServer({ port: 0, token: TOKEN, serverInfo: { name: "obsidian-vault", version: "0.4.0" } }, ro);
    await s2.start();
    try {
      const url = `http://127.0.0.1:${s2.address()?.port}/mcp`;
      const list = await fetch(url, mcpPost(TOKEN, 1, "tools/list"));
      const names = ((await list.json()) as { result: { tools: Array<{ name: string }> } }).result.tools.map((t) => t.name);
      expect(names).not.toContain("note_create");

      // Even if called directly, the tool refuses.
      const callRes = await fetch(url, mcpPost(TOKEN, 2, "tools/call", { name: "note_create", arguments: { title: "x", content: "y" } }));
      const json = (await callRes.json()) as { error?: { code: number } };
      // Unknown to the (read-only) registry → invalid params.
      expect(json.error?.code).toBe(RPC.INVALID_PARAMS);
    } finally {
      await s2.stop();
    }
  });

});

describe("MCP bridge — resources & prompts", () => {
  it("serves resources and prompts from the configured providers", async () => {
    const listed = await rpc("resources/list");
    const json = (await listed.json()) as { result: { resources: Array<{ uri: string }> } };
    expect(json.result.resources.map((r) => r.uri)).toEqual(["obsidian://vault/Notes/Welcome.md"]);
    const prompts = await rpc("prompts/list");
    expect(((await prompts.json()) as { result: { prompts: Array<{ name: string }> } }).result.prompts.map((p) => p.name)).toEqual(["seeded"]);
  });
});

describe("MCP bridge — browser origins", () => {
  const listFrom = (origin?: string, token: string | null = TOKEN): Promise<Response> => {
    const request = mcpPost(token, 1, "tools/list");
    return fetch(base, { ...request, headers: { ...request.headers, ...(origin === undefined ? {} : { origin }) } });
  };
  const corsHeaders = (res: Response): string[] => [...res.headers.keys()].filter((k) => k.startsWith("access-control-"));

  it("sends no CORS headers to a client without an Origin", async () => {
    const res = await listFrom();
    expect(res.status).toBe(200);
    expect(corsHeaders(res)).toEqual([]);
  });

  it("sends no CORS headers on a preflight without an Origin", async () => {
    const res = await fetch(base, { method: "OPTIONS" });
    expect(corsHeaders(res)).toEqual([]);
  });

  it.each(["http://localhost:5173", "https://127.0.0.1:8443", "http://[::1]:3000", "http://localhost"])(
    "echoes the loopback origin %s",
    async (origin) => {
      const res = await listFrom(origin);
      expect(res.status).toBe(200);
      expect(res.headers.get("access-control-allow-origin")).toBe(origin);
      expect(res.headers.get("vary")).toContain("Origin");
      expect(res.headers.get("access-control-allow-headers")).toBe("content-type, authorization, mcp-protocol-version, mcp-method, mcp-name");
    },
  );

  it("answers a preflight from a loopback origin", async () => {
    const res = await fetch(base, { method: "OPTIONS", headers: { origin: "http://localhost:3000" } });
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe("http://localhost:3000");
    expect(res.headers.get("access-control-allow-methods")).toContain("POST");
  });

  it.each(["https://example.com", "null", "http://localhost.evil.com", "http://127.0.0.1.evil.com:80", "not a url", "file:///tmp/x.html"])(
    "rejects the origin %s with 403 before the token check",
    async (origin) => {
      // No token: a 403 (not 401) proves the origin is checked first.
      const res = await listFrom(origin, null);
      expect(res.status).toBe(403);
      expect(res.headers.get("access-control-allow-origin")).toBeNull();
      expect(((await res.json()) as { error: string }).error).toMatch(/origin/i);
    },
  );

  it("rejects a preflight from a foreign origin with 403", async () => {
    const res = await fetch(base, { method: "OPTIONS", headers: { origin: "https://example.com" } });
    expect(res.status).toBe(403);
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });
});

describe("MCP bridge — body size limits", () => {
  async function startIsolatedServer(): Promise<{ srv: McpHttpServer; url: string }> {
    const app2 = new App();
    const tools = new VaultTools(app2 as never, { allowWrites: false, defaultFolder: "Claude" });
    const srv = new McpHttpServer(
      { port: 0, token: TOKEN, serverInfo: { name: "obsidian-vault", version: "0.4.0" } },
      tools,
    );
    await srv.start();
    const addr = srv.address();
    if (!addr) throw new Error("isolated server did not bind");
    return { srv, url: `http://127.0.0.1:${addr.port}/mcp` };
  }

  it("returns HTTP 413 for request bodies exceeding 5 MB and keeps serving afterwards", async () => {
    const { srv, url } = await startIsolatedServer();
    try {
      const res = await fetch(url, mcpPost(TOKEN, 1, "tools/list", { pad: "x".repeat(5 * 1024 * 1024 + 1024) }));
      expect(res.status).toBe(413);

      const ok = await fetch(url, mcpPost(TOKEN, 2, "tools/list"));
      expect(ok.status).toBe(200);
      expect(srv.stats().activeRequests).toBe(0);
    } finally {
      await srv.stop();
    }
  });

  it("returns HTTP 413 for chunked streaming bodies exceeding 5 MB without Content-Length", async () => {
    const { srv, url } = await startIsolatedServer();
    try {
      const chunk = new Uint8Array(1024 * 1024);
      chunk.fill(0x61);
      let sent = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent >= 6) {
            controller.close();
            return;
          }
          sent++;
          controller.enqueue(chunk);
        },
      });
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
        body: stream,
        // @ts-expect-error Node/undici streaming request body requires duplex
        duplex: "half",
      });
      expect(res.status).toBe(413);
      expect(srv.stats().activeRequests).toBe(0);
    } finally {
      await srv.stop();
    }
  });
});
