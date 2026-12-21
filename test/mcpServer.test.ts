// End-to-end test of the MCP bridge over a real HTTP socket: boots the actual
// McpHttpServer, wires it to VaultTools backed by an in-memory vault (the
// "obsidian" import is aliased to test/fakes/obsidian.ts), and drives the real
// JSON-RPC handshake + tool calls with fetch — exactly as Claude Code / Claude
// Desktop would over the http transport.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { App } from "obsidian";
import { McpHttpServer } from "../src/mcp/server";
import { VaultTools } from "../src/mcp/vaultTools";
import { MCP_PROTOCOL_VERSION, RPC } from "../src/mcp/protocol";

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

/** POST a JSON-RPC payload with the bearer token (unless overridden). */
async function rpc(body: unknown, opts: { token?: string | null } = {}): Promise<Response> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  const token = opts.token === undefined ? TOKEN : opts.token;
  if (token) headers["authorization"] = `Bearer ${token}`;
  return fetch(base, { method: "POST", headers, body: JSON.stringify(body) });
}

async function call(name: string, args: Record<string, unknown>, id = 99): Promise<{ text?: string; isError?: boolean; error?: { code: number } }> {
  const res = await rpc({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
  const json = (await res.json()) as { result?: { content?: Array<{ text: string }>; isError?: boolean }; error?: { code: number } };
  return { text: json.result?.content?.[0]?.text, isError: json.result?.isError, error: json.error };
}

describe("MCP bridge — transport & auth", () => {
  it("rejects requests without a bearer token (401)", async () => {
    const res = await rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, { token: null });
    expect(res.status).toBe(401);
  });

  it("rejects a wrong bearer token (401)", async () => {
    const res = await rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, { token: "nope" });
    expect(res.status).toBe(401);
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
    const res = await fetch(`${base}-other`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    expect(res.status).toBe(404);
  });

  it("reports a JSON parse error per JSON-RPC", async () => {
    const res = await fetch(base, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: "{ not json",
    });
    const json = (await res.json()) as { error?: { code: number } };
    expect(json.error?.code).toBe(RPC.PARSE_ERROR);
  });
});

describe("MCP bridge — handshake & discovery", () => {
  it("completes the initialize handshake", async () => {
    const res = await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: MCP_PROTOCOL_VERSION } });
    const json = (await res.json()) as { result: { protocolVersion: string; serverInfo: { name: string }; capabilities: unknown } };
    expect(json.result.protocolVersion).toBe(MCP_PROTOCOL_VERSION);
    expect(json.result.serverInfo.name).toBe("obsidian-vault");
    expect(json.result.capabilities).toBeDefined();
  });

  it("keeps the session id when a live session initializes again", async () => {
    const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: MCP_PROTOCOL_VERSION } };
    const first = await rpc(init);
    const session = first.headers.get("mcp-session-id");
    expect(session).toBeTruthy();
    const again = await fetch(base, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", "mcp-session-id": session ?? "" },
      body: JSON.stringify({ ...init, id: 2 }),
    });
    expect(again.status).toBe(200);
    expect(again.headers.get("mcp-session-id")).toBe(session);
  });

  it("accepts the initialized notification with 202 and no body", async () => {
    const res = await rpc({ jsonrpc: "2.0", method: "notifications/initialized" });
    expect(res.status).toBe(202);
    expect(await res.text()).toBe("");
  });

  it("lists vault tools including write tools when writes are allowed", async () => {
    const res = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const json = (await res.json()) as { result: { tools: Array<{ name: string }> } };
    const names = json.result.tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(["vault_search", "note_read", "list_recent", "vault_tags", "note_create", "note_append"]));
    expect(names).not.toContain("research_evidence_create");
    expect(names).not.toContain("research_outline_create");
  });

  it("tracks handled requests for the status UI", async () => {
    const before = server.stats();
    const res = await rpc({ jsonrpc: "2.0", id: 22, method: "tools/list" });
    const json = (await res.json()) as { result: { tools: Array<{ name: string }> } };
    expect(json.result.tools.length).toBeGreaterThan(0);
    const after = server.stats();
    expect(after.handledRequests).toBeGreaterThan(before.handledRequests);
    expect(after.activeRequests).toBe(0);
  });
});

describe("MCP bridge — structured results", () => {
  async function structured(name: string, args: Record<string, unknown>): Promise<{ text: string; structuredContent: unknown }> {
    const res = await rpc({ jsonrpc: "2.0", id: 40, method: "tools/call", params: { name, arguments: args } });
    const json = (await res.json()) as { result: { content: Array<{ text: string }>; structuredContent?: unknown } };
    return { text: json.result.content[0]?.text ?? "", structuredContent: json.result.structuredContent };
  }

  it("declares an outputSchema on every read tool", async () => {
    const res = await rpc({ jsonrpc: "2.0", id: 41, method: "tools/list" });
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

  it("supports JSON-RPC batches", async () => {
    const res = await rpc([
      { jsonrpc: "2.0", id: 10, method: "ping" },
      { jsonrpc: "2.0", id: 11, method: "tools/list" },
    ]);
    const json = (await res.json()) as Array<{ id: number }>;
    expect(json).toHaveLength(2);
    expect(json.map((r) => r.id).sort()).toEqual([10, 11]);
  });

  it("returns 202 with empty body for an all-notification batch", async () => {
    const res = await rpc([
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } },
    ]);
    expect(res.status).toBe(202);
    expect(await res.text()).toBe("");
  });

  it("returns 200 with only request responses for a mixed batch", async () => {
    const res = await rpc([
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 12, method: "ping" },
    ]);
    expect(res.status).toBe(200);
    const json = (await res.json()) as Array<{ id: number }>;
    expect(json).toHaveLength(1);
    expect(json[0]!.id).toBe(12);
  });

  it("executes both hidden research compatibility aliases without advertising them", async () => {
    const project = JSON.parse((await call("research_project_create", {
      title: "Compatibility",
      question: "Do legacy clients keep working?",
      folder: "Research/Compatibility",
    })).text ?? "{}").path as string;
    const source = JSON.parse((await call("research_source_import", {
      project,
      title: "Legacy source",
      source_kind: "web",
      url: "https://example.test/legacy",
      captured_text: "A stable result.",
    })).text ?? "{}").path as string;

    const evidence = await call("research_evidence_create", {
      project,
      source,
      title: "Legacy evidence",
      excerpt: "A stable result.",
    });
    expect(evidence.isError).toBe(false);
    expect(JSON.parse(evidence.text ?? "{}").path).toContain("Research/Compatibility/Evidence/");

    const outline = await call("research_outline_create", { project, claims: [] });
    expect(outline.isError).toBe(false);
    expect(JSON.parse(outline.text ?? "{}").path).toBe("Research/Compatibility/Documents/Outline.md");
  });

  it("still rejects an unrelated unadvertised tool as method-not-found", async () => {
    const result = await call("research_unadvertised_unknown", {});
    expect(result.error?.code).toBe(RPC.METHOD_NOT_FOUND);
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
      const list = await fetch(url, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
      const names = ((await list.json()) as { result: { tools: Array<{ name: string }> } }).result.tools.map((t) => t.name);
      expect(names).not.toContain("note_create");

      // Even if called directly, the tool refuses.
      const callRes = await fetch(url, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "note_create", arguments: { title: "x", content: "y" } } }) });
      const json = (await callRes.json()) as { error?: { code: number } };
      // Unknown to the (read-only) registry → method-not-found.
      expect(json.error?.code).toBe(RPC.METHOD_NOT_FOUND);
    } finally {
      await s2.stop();
    }
  });

  it("routes hidden research aliases through the disabled-write gate", async () => {
    const app2 = new App();
    const ro = new VaultTools(app2 as never, { allowWrites: false, defaultFolder: "Claude" });
    const s2 = new McpHttpServer({ port: 0, token: TOKEN, serverInfo: { name: "obsidian-vault", version: "0.4.0" } }, ro);
    await s2.start();
    try {
      const url = `http://127.0.0.1:${s2.address()?.port}/mcp`;
      for (const name of ["research_evidence_create", "research_outline_create"]) {
        const response = await fetch(url, {
          method: "POST",
          headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name, arguments: {} } }),
        });
        const json = (await response.json()) as { result?: { content?: Array<{ text: string }>; isError?: boolean }; error?: { code: number } };
        expect(json.error).toBeUndefined();
        expect(json.result?.isError).toBe(true);
        expect(json.result?.content?.[0]?.text).toMatch(/write tools.*disabled/i);
      }
    } finally {
      await s2.stop();
    }
  });
});

describe("MCP bridge — hidden tools option", () => {
  it("calls a hidden tool without listing it", async () => {
    const hidden = new McpHttpServer(
      { port: 0, token: TOKEN, serverInfo: { name: "obsidian-vault", version: "0.4.0" } },
      { definitions: () => [{ name: "shown", description: "s", inputSchema: { type: "object" } }], call: async (name) => `ran:${name}` },
      undefined,
      new Set(["secret_tool"]),
    );
    await hidden.start();
    const addr = hidden.address();
    const url = `http://127.0.0.1:${addr!.port}/mcp`;
    const headers = { "content-type": "application/json", authorization: `Bearer ${TOKEN}` };
    const list = await (await fetch(url, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) })).json() as { result: { tools: { name: string }[] } };
    expect(list.result.tools.map((t) => t.name)).toEqual(["shown"]);
    const run = await (await fetch(url, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "secret_tool", arguments: {} } }) })).json() as { result: { content: { text: string }[] } };
    expect(run.result.content[0]!.text).toBe("ran:secret_tool");
    await hidden.stop();
  });
});

describe("MCP bridge — 2025-06-18 transport rules", () => {
  const initialize = () => rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });

  it("issues a session id on initialize and accepts it afterwards", async () => {
    const res = await initialize();
    const sid = res.headers.get("mcp-session-id");
    expect(sid).toMatch(/^[0-9a-f-]{36}$/);
    const ping = await fetch(base, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}`, "mcp-session-id": sid! }, body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }) });
    expect(ping.status).toBe(200);
  });

  it("still serves clients that never send a session id", async () => {
    const res = await rpc({ jsonrpc: "2.0", id: 1, method: "ping" });
    expect(res.status).toBe(200);
  });

  it("rejects an unknown session id with 404", async () => {
    const res = await fetch(base, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}`, "mcp-session-id": "00000000-0000-4000-8000-000000000000" }, body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }) });
    expect(res.status).toBe(404);
  });

  it("DELETE ends a session", async () => {
    const sid = (await initialize()).headers.get("mcp-session-id")!;
    const del = await fetch(base, { method: "DELETE", headers: { authorization: `Bearer ${TOKEN}`, "mcp-session-id": sid } });
    expect(del.status).toBe(200);
    const after = await fetch(base, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}`, "mcp-session-id": sid }, body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }) });
    expect(after.status).toBe(404);
    const unknown = await fetch(base, { method: "DELETE", headers: { authorization: `Bearer ${TOKEN}`, "mcp-session-id": sid } });
    expect(unknown.status).toBe(404);
  });

  it("GET is not offered (no server stream)", async () => {
    const res = await fetch(base, { method: "GET", headers: { authorization: `Bearer ${TOKEN}` } });
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("POST, DELETE");
  });

  it("checks the MCP-Protocol-Version header", async () => {
    const bad = await fetch(base, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}`, "mcp-protocol-version": "1999-01-01" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) });
    expect(bad.status).toBe(400);
    const old = await fetch(base, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}`, "mcp-protocol-version": "2024-11-05" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) });
    expect(old.status).toBe(200);
  });

  it("serves resources and prompts from the configured providers", async () => {
    const listed = await rpc({ jsonrpc: "2.0", id: 1, method: "resources/list" });
    const json = (await listed.json()) as { result: { resources: Array<{ uri: string }> } };
    expect(json.result.resources.map((r) => r.uri)).toEqual(["obsidian://vault/Notes/Welcome.md"]);
    const prompts = await rpc({ jsonrpc: "2.0", id: 2, method: "prompts/list" });
    expect(((await prompts.json()) as { result: { prompts: Array<{ name: string }> } }).result.prompts.map((p) => p.name)).toEqual(["seeded"]);
  });
});

describe("MCP bridge — browser origins", () => {
  const ping = { jsonrpc: "2.0", id: 1, method: "ping" };
  const withOrigin = (origin?: string, token: string | null = TOKEN): Record<string, string> => ({
    "content-type": "application/json",
    ...(token ? { authorization: `Bearer ${token}` } : {}),
    ...(origin === undefined ? {} : { origin }),
  });
  const corsHeaders = (res: Response): string[] => [...res.headers.keys()].filter((k) => k.startsWith("access-control-"));

  it("sends no CORS headers to a client without an Origin", async () => {
    const res = await fetch(base, { method: "POST", headers: withOrigin(), body: JSON.stringify(ping) });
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
      const res = await fetch(base, { method: "POST", headers: withOrigin(origin), body: JSON.stringify(ping) });
      expect(res.status).toBe(200);
      expect(res.headers.get("access-control-allow-origin")).toBe(origin);
      expect(res.headers.get("vary")).toContain("Origin");
      expect(res.headers.get("access-control-allow-headers")).toContain("authorization");
      expect(res.headers.get("access-control-expose-headers")).toBe("mcp-session-id");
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
      const res = await fetch(base, { method: "POST", headers: withOrigin(origin, null), body: JSON.stringify(ping) });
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

describe("MCP bridge — session bounds & body size limits", () => {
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

  async function initSession(url: string): Promise<string> {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: MCP_PROTOCOL_VERSION } }),
    });
    expect(res.status).toBe(200);
    const sid = res.headers.get("mcp-session-id");
    expect(sid).toBeTruthy();
    return sid!;
  }

  async function pingSession(url: string, sid: string): Promise<Response> {
    return fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}`, "mcp-session-id": sid },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }),
    });
  }

  it("caps live sessions at 256 and evicts the oldest session on insert", async () => {
    const { srv, url } = await startIsolatedServer();
    try {
      const sids: string[] = [];
      for (let i = 0; i < 256; i++) {
        sids.push(await initSession(url));
      }
      const newest = await initSession(url);

      expect((await pingSession(url, sids[0]!)).status).toBe(404);
      expect((await pingSession(url, sids[1]!)).status).toBe(200);
      expect((await pingSession(url, newest)).status).toBe(200);
    } finally {
      await srv.stop();
    }
  });

  it("refreshes session recency on active use so oldest unused session is evicted", async () => {
    const { srv, url } = await startIsolatedServer();
    try {
      const sids: string[] = [];
      for (let i = 0; i < 256; i++) {
        sids.push(await initSession(url));
      }
      // Touch the oldest session so sids[1] becomes the least-recently-used.
      expect((await pingSession(url, sids[0]!)).status).toBe(200);

      const newest = await initSession(url);
      expect((await pingSession(url, sids[0]!)).status).toBe(200);
      expect((await pingSession(url, sids[1]!)).status).toBe(404);
      expect((await pingSession(url, newest)).status).toBe(200);
    } finally {
      await srv.stop();
    }
  });

  it("returns HTTP 413 for request bodies exceeding 5 MB and keeps serving afterwards", async () => {
    const { srv, url } = await startIsolatedServer();
    try {
      const oversized = JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "ping",
        params: { pad: "x".repeat(5 * 1024 * 1024 + 1024) },
      });
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
        body: oversized,
      });
      expect(res.status).toBe(413);

      const ok = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }),
      });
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
