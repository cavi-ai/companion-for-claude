import { afterEach, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { strFromU8, unzipSync } from "fflate";
import Ajv from "ajv";
import addFormats from "ajv-formats";
import manifestSchema from "../fixtures/mcpb/manifest-v0.3.schema.json";
import {
  COMPANION_APP_DIR,
  companionDataDir,
} from "../../src/integrations/bridgePaths";
import {
  EXTENSION_VERSION,
  PROXY_SOURCE,
  buildExtensionBundle,
  connectionFileBody,
  connectionFilePath,
  connectorScriptPath,
  extensionManifest,
  refreshedConnectionBody,
  vaultConnectionFilePath,
} from "../../src/integrations/desktopExtension";
import { MCP_PROTOCOL_VERSION } from "../../src/mcp/protocol";
import { mcpMessage } from "../fakes/mcpClient";

// The published JSON Schema omits MCPB's runtime version-presence refinement.
const validateManifest = addFormats(new Ajv({ allErrors: false })).compile({
  ...manifestSchema,
  anyOf: [{ required: ["manifest_version"] }, { required: ["dxt_version"] }],
});

describe("Claude Desktop extension bundle", () => {
  it("carries a manifest the official MCPB 0.3 schema accepts", () => {
    const valid = validateManifest(extensionManifest(EXTENSION_VERSION));
    expect(validateManifest.errors ?? []).toEqual([]);
    expect(valid).toBe(true);
  });

  it.each([
    { manifest_version: undefined },
    { manifest_version: "0.2" },
    { unexpected: true },
    { server: { type: "node" } },
    { author: { name: "Example", url: "invalid-url" } },
    { tools: [{ name: 123 }] },
  ])("rejects an invalid manifest: %j", (invalid) => {
    expect(validateManifest({ ...extensionManifest(EXTENSION_VERSION), ...invalid })).toBe(false);
  });

  it("stops reporting errors at the first invalid tool in an oversized list", () => {
    const tools = Array.from({ length: 10_000 }, () => ({ name: 123 }));
    let laterReads = 0;
    Object.defineProperty(tools, 1, { get: () => { laterReads++; return { name: 123 }; } });
    expect(validateManifest({
      ...extensionManifest(EXTENSION_VERSION),
      tools,
    })).toBe(false);
    expect(validateManifest.errors).toHaveLength(1);
    expect(laterReads).toBe(0);
  });

  it("zips the manifest and the proxy at the root and asks for no settings at install", () => {
    const files = unzipSync(buildExtensionBundle(EXTENSION_VERSION));
    expect(Object.keys(files).sort()).toEqual(["manifest.json", "server/index.js"]);
    const manifest = JSON.parse(strFromU8(files["manifest.json"]!)) as Record<string, any>;
    expect(manifest.server.mcp_config).toEqual({ command: "node", args: ["${__dirname}/server/index.js"] });
    expect(manifest.user_config).toBeUndefined();
    expect(strFromU8(files["server/index.js"]!)).toBe(PROXY_SOURCE);
  });

  it("puts the connection file in the platform's per-user application data", () => {
    expect(connectionFilePath("darwin", "/Users/me/", {})).toBe("/Users/me/Library/Application Support/Companion for Claude/bridge.json");
    expect(connectionFilePath("win32", "C:\\Users\\me", { APPDATA: "C:\\Users\\me\\AppData\\Roaming\\" }))
      .toBe("C:\\Users\\me\\AppData\\Roaming\\Companion for Claude\\bridge.json");
    expect(connectionFilePath("win32", "C:\\Users\\me", {})).toBe("C:\\Users\\me\\AppData\\Roaming\\Companion for Claude\\bridge.json");
    expect(connectorScriptPath("darwin", "/Users/me", {})).toBe("/Users/me/Library/Application Support/Companion for Claude/server/index.js");
    expect(connectorScriptPath("win32", "C:\\Users\\me", {})).toBe("C:\\Users\\me\\AppData\\Roaming\\Companion for Claude\\server\\index.js");
    expect(connectionFilePath("linux", "/home/me/", {})).toBe("/home/me/.config/Companion for Claude/bridge.json");
    expect(connectionFilePath("linux", "/home/me", { XDG_CONFIG_HOME: "/xdg/config/" }))
      .toBe("/xdg/config/Companion for Claude/bridge.json");
    expect(connectionFilePath("linux", "/home/me", { XDG_CONFIG_HOME: "   " }))
      .toBe("/home/me/.config/Companion for Claude/bridge.json");
    expect(connectorScriptPath("linux", "/home/me", {})).toBe("/home/me/.config/Companion for Claude/server/index.js");
  });

  it("reuses shared bridgePaths companionDataDir and COMPANION_APP_DIR across all platforms", () => {
    expect(COMPANION_APP_DIR).toBe("Companion for Claude");
    const cases: Array<{ platform: "darwin" | "win32" | "linux"; home: string; env: Record<string, string | undefined>; expectedDir: string; sep: string }> = [
      { platform: "darwin", home: "/Users/me/", env: {}, expectedDir: "/Users/me/Library/Application Support/Companion for Claude", sep: "/" },
      { platform: "win32", home: "C:\\Users\\me", env: { APPDATA: "C:\\Users\\me\\AppData\\Roaming\\" }, expectedDir: "C:\\Users\\me\\AppData\\Roaming\\Companion for Claude", sep: "\\" },
      { platform: "win32", home: "C:\\Users\\me", env: {}, expectedDir: "C:\\Users\\me\\AppData\\Roaming\\Companion for Claude", sep: "\\" },
      { platform: "linux", home: "/home/me/", env: {}, expectedDir: "/home/me/.config/Companion for Claude", sep: "/" },
      { platform: "linux", home: "/home/me", env: { XDG_CONFIG_HOME: "/xdg/config/" }, expectedDir: "/xdg/config/Companion for Claude", sep: "/" },
      { platform: "linux", home: "/home/me", env: { XDG_CONFIG_HOME: "   " }, expectedDir: "/home/me/.config/Companion for Claude", sep: "/" },
    ];
    for (const c of cases) {
      expect(companionDataDir(c.platform, c.home, c.env)).toBe(c.expectedDir);
      expect(connectionFilePath(c.platform, c.home, c.env)).toBe(`${c.expectedDir}${c.sep}bridge.json`);
    }
  });

  it("gives each vault its own connection file, keyed by its path", () => {
    const notes = vaultConnectionFilePath("darwin", "/Users/me", {}, { name: "Field Notes", path: "/v/Field Notes" });
    expect(notes).toMatch(/^\/Users\/me\/Library\/Application Support\/Companion for Claude\/vaults\/Field-Notes-[0-9a-f]{8}\/bridge\.json$/);
    expect(vaultConnectionFilePath("darwin", "/Users/me", {}, { name: "Field Notes", path: "/w/Field Notes" })).not.toBe(notes);
    expect(vaultConnectionFilePath("darwin", "/Users/me", {}, { name: "Field Notes", path: "/v/Field Notes" })).toBe(notes);
    expect(vaultConnectionFilePath("win32", "C:\\Users\\me", {}, { name: "../..", path: "C:\\v" })).toMatch(/^C:\\Users\\me\\AppData\\Roaming\\Companion for Claude\\vaults\\vault-[0-9a-f]{8}\\bridge\.json$/);
    expect(JSON.parse(connectionFileBody("http://127.0.0.1:1/mcp", "t"))).toEqual({ url: "http://127.0.0.1:1/mcp", token: "t" });
    expect(JSON.parse(connectionFileBody("http://127.0.0.1:1/mcp", "t", { name: "Notes", path: "/v/Notes" })))
      .toEqual({ url: "http://127.0.0.1:1/mcp", token: "t", vault: "Notes", vaultPath: "/v/Notes" });
  });
});

describe("refreshedConnectionBody", () => {
  const vault = { name: "Notes", path: "/v/Notes" };
  const owned = connectionFileBody("http://127.0.0.1:22360/mcp", "old", vault);

  it("moves a file this vault owns to the bridge's current address and token", () => {
    expect(JSON.parse(refreshedConnectionBody(owned, "http://127.0.0.1:22361/mcp", "new", vault)!))
      .toEqual({ url: "http://127.0.0.1:22361/mcp", token: "new", vault: "Notes", vaultPath: "/v/Notes" });
  });

  it("leaves a current file, another vault's file, an unclaimed file and a missing or broken file alone", () => {
    expect(refreshedConnectionBody(owned, "http://127.0.0.1:22360/mcp", "old", vault)).toBeNull();
    expect(refreshedConnectionBody(owned, "http://127.0.0.1:1/mcp", "new", { name: "Other", path: "/v/Other" })).toBeNull();
    expect(refreshedConnectionBody(connectionFileBody("http://127.0.0.1:22360/mcp", "old"), "http://127.0.0.1:1/mcp", "new", vault)).toBeNull();
    expect(refreshedConnectionBody(null, "http://127.0.0.1:1/mcp", "new", vault)).toBeNull();
    expect(refreshedConnectionBody("{", "http://127.0.0.1:1/mcp", "new", vault)).toBeNull();
  });
});

const TOOLS = [{ name: "vault_search", inputSchema: { type: "object" } }];
const LISTED = { resultType: "complete", tools: TOOLS, ttlMs: 0, cacheScope: "private" };
const FOUND = { resultType: "complete", content: [{ type: "text", text: "Notes/Heron.md" }], isError: false };
const PROXY_META = { "io.modelcontextprotocol/serverInfo": { name: "obsidian-vault", version: EXTENSION_VERSION } };

/**
 * A stand-in for Companion's bridge: JSON replies, 401 for a wrong token, 400 for a request without its headers.
 * `afterReply` runs once a request is answered, so a test can change the bridge at a known point.
 */
function bridge(accepted: { token: string }, afterReply?: (method: string) => void, toolReplyOrder?: readonly string[]) {
  const seen: Array<{ method: string; name: string | undefined; auth: string | undefined }> = [];
  const toolReplies = new Map<string, () => void>();
  const server: Server = createServer((req: IncomingMessage, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => { body += chunk.toString(); });
    req.on("end", () => {
      const message = JSON.parse(body) as { id: number | string; method: string };
      seen.push({ method: message.method, name: req.headers["mcp-name"] as string | undefined, auth: req.headers.authorization });
      if (req.headers.authorization !== `Bearer ${accepted.token}`) { res.writeHead(401).end("{}"); return; }
      if (req.headers["mcp-protocol-version"] !== MCP_PROTOCOL_VERSION || req.headers["mcp-method"] !== message.method) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32020, message: "Header mismatch" } }));
        return;
      }
      if (message.method !== "tools/list" && message.method !== "tools/call") {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: `Method not found: ${message.method}` } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      const result = message.method === "tools/list" ? LISTED : FOUND;
      const reply = () => { res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result })); afterReply?.(message.method); };
      if (toolReplyOrder?.includes(message.method)) {
        toolReplies.set(message.method, reply);
        if (toolReplyOrder.every((method) => toolReplies.has(method))) {
          for (const method of toolReplyOrder) toolReplies.get(method)!();
        }
      } else reply();
    });
  });
  return {
    seen,
    listen: () => new Promise<string>((resolve) => server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve(`http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}/mcp`);
    })),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const proxyFile = (() => {
  const dir = mkdtempSync(join(tmpdir(), "companion-proxy-"));
  const file = join(dir, "index.js");
  writeFileSync(file, PROXY_SOURCE);
  return file;
})();

const proxyPlatform = process.platform === "win32" || process.platform === "linux" ? process.platform : "darwin";

/** A home folder holding Companion's connection file, as the proxy finds it on this platform. */
function home(connection?: { url: string; token: string; vault?: string }) {
  const dir = mkdtempSync(join(tmpdir(), "companion-home-"));
  const env = { HOME: dir, USERPROFILE: dir, APPDATA: join(dir, "AppData") };
  const file = connectionFilePath(proxyPlatform, dir, env);
  const write = (value: { url: string; token: string; vault?: string }) => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, connectionFileBody(value.url, value.token, value.vault ? { name: value.vault, path: `/v/${value.vault}` } : undefined));
  };
  if (connection) write(connection);
  return {
    env,
    file,
    tools: join(dirname(file), "tools.json"),
    write,
  };
}

/** A stand-in for the platform's URL opener on PATH. */
function opener(code: number, copy?: { from: string; to: string }) {
  const dir = mkdtempSync(join(tmpdir(), "companion-open-"));
  const record = join(dir, "args.txt");
  const lines = ["#!/bin/sh", `printf '%s\\n' "$@" > '${record}'`];
  if (copy) lines.push(`cp '${copy.from}' '${copy.to}'`);
  lines.push(`exit ${code}`);
  const executable = join(dir, proxyPlatform === "linux" ? "xdg-open" : "open");
  writeFileSync(executable, `${lines.join("\n")}\n`);
  chmodSync(executable, 0o755);
  return { path: `${dir}${delimiter}${process.env.PATH ?? ""}`, args: () => (existsSync(record) ? readFileSync(record, "utf8").trim().split("\n") : []) };
}

/** Run the proxy under plain node: send `lines` on stdin, close it, and collect each JSON line it prints. */
function runProxy(env: Record<string, string>, lines: unknown[], args: string[] = []): Promise<Array<Record<string, any>>> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [proxyFile, ...args], { env: { PATH: process.env.PATH ?? "", ...env }, stdio: ["pipe", "pipe", "inherit"] });
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => { out += chunk.toString(); });
    child.on("error", reject);
    child.on("close", () => resolve(out.split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, any>)));
    void (async () => {
      for (const line of lines) {
        child.stdin.write(`${JSON.stringify(line)}\n`);
        await new Promise((r) => setTimeout(r, 40));
      }
      child.stdin.end();
    })();
  });
}

const DISCOVER = mcpMessage(1, "server/discover");
const LIST = mcpMessage(2, "tools/list");
const CALL = mcpMessage(3, "tools/call", { name: "vault_search", arguments: { query: "heron" } });
const LISTEN = mcpMessage("listen", "subscriptions/listen", { notifications: { toolsListChanged: true, promptsListChanged: true } });
const CLOSED = "http://127.0.0.1:9/mcp";

describe("Claude Desktop extension proxy", () => {
  let server: ReturnType<typeof bridge> | null = null;
  afterEach(async () => { await server?.close(); server = null; });

  it("answers discovery and lists the saved tools while Obsidian is closed", async () => {
    const user = home({ url: CLOSED, token: "tok" });
    writeFileSync(user.tools, JSON.stringify(TOOLS));
    const replies = await runProxy(user.env, [DISCOVER, LIST]);
    expect(replies[0]).toMatchObject({ id: 1, result: { resultType: "complete", supportedVersions: ["2026-07-28"], capabilities: { tools: { listChanged: true } }, _meta: PROXY_META } });
    expect(replies[1]).toEqual({ jsonrpc: "2.0", id: 2, result: { ...LISTED, _meta: PROXY_META } });
  });

  it("rejects initialize, another revision and a request without its _meta", async () => {
    const replies = await runProxy(home({ url: CLOSED, token: "tok" }).env, [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "c", version: "1" } } },
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: { _meta: { ...LIST.params._meta, "io.modelcontextprotocol/protocolVersion": "1999-01-01" } } },
      { jsonrpc: "2.0", id: 3, method: "tools/list" },
      mcpMessage(4, "initialize"),
    ]);
    expect(replies[0]).toEqual({ jsonrpc: "2.0", id: 1, error: { code: -32022, message: "Unsupported protocol version", data: { supported: ["2026-07-28"], requested: "2025-06-18" } } });
    expect(replies[1]).toMatchObject({ id: 2, error: { code: -32022, data: { requested: "1999-01-01" } } });
    expect(replies[2]).toMatchObject({ id: 3, error: { code: -32602 } });
    expect(replies[3]).toMatchObject({ id: 4, error: { code: -32601, message: expect.stringContaining("2026-07-28") } });
  });

  it("rejects malformed requests before serving discovery or accepting subscriptions", async () => {
    const replies = await runProxy(home().env, [
      { ...DISCOVER, jsonrpc: "1.0" },
      { ...DISCOVER, id: true },
      { ...LISTEN, id: null },
      { ...LISTEN, method: "" },
      {
        ...LISTEN,
        params: { ...LISTEN.params, _meta: { ...LISTEN.params._meta, "io.modelcontextprotocol/clientCapabilities": [] } },
      },
    ]);
    expect(replies).toHaveLength(5);
    for (const response of replies.slice(0, 4)) {
      expect(response).toMatchObject({ jsonrpc: "2.0", error: { code: -32600 } });
      expect(response).not.toHaveProperty("id");
    }
    expect(replies[4]).toMatchObject({ id: LISTEN.id, error: { code: -32602 } });
  });

  it("relays the bridge's own error for a method it does not implement", async () => {
    server = bridge({ token: "tok" });
    const url = await server.listen();
    const replies = await runProxy(home({ url, token: "tok" }).env, [mcpMessage(5, "ping")]);
    expect(replies).toEqual([{ jsonrpc: "2.0", id: 5, error: { code: -32601, message: "Method not found: ping" } }]);
  });

  it("sends no reply to a request the client cancelled", async () => {
    // The bridge holds the call until the list request arrives, after the cancellation.
    server = bridge({ token: "tok" }, undefined, ["tools/call", "tools/list"]);
    const url = await server.listen();
    const replies = await runProxy(home({ url, token: "tok" }).env, [CALL, { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 3 } }, LIST]);
    expect(replies.map((r) => r.id)).toEqual([2]);
  });

  it.each([
    { order: ["tools/list", "tools/call"] },
    { order: ["tools/call", "tools/list"] },
  ])("relays requests with their headers and saves the tool list ($order)", async ({ order }) => {
    server = bridge({ token: "tok" }, undefined, order);
    const url = await server.listen();
    const user = home({ url, token: "tok" });
    const replies = await runProxy(user.env, [DISCOVER, LIST, CALL]);
    expect(replies.map((r) => r.id).sort()).toEqual([1, 2, 3]);
    expect(replies.find((r) => r.id === 2)!.result).toEqual(LISTED);
    expect(replies.find((r) => r.id === 3)!.result.content[0].text).toBe("Notes/Heron.md");
    expect(server.seen).toHaveLength(2);
    expect(server.seen).toEqual(expect.arrayContaining([
      { method: "tools/list", name: undefined, auth: "Bearer tok" },
      { method: "tools/call", name: "vault_search", auth: "Bearer tok" },
    ]));
    expect(JSON.parse(readFileSync(user.tools, "utf8"))).toEqual(TOOLS);
  });

  it("picks up a new token from the connection file without being reinstalled", async () => {
    const accepted = { token: "old" };
    let user: ReturnType<typeof home> | null = null;
    // Companion issuing a new token after the first reply: the bridge and the connection file change together.
    server = bridge(accepted, () => { accepted.token = "new"; user?.write({ url, token: "new" }); });
    const url = await server.listen();
    user = home({ url, token: "old" });
    const replies = await runProxy(user.env, [CALL, LIST]);
    expect(replies.map((r) => r.id)).toEqual([3, 2]);
    expect(replies[1]!.result).toEqual(LISTED);
    expect(server.seen.map((s) => `${s.method} ${s.auth}`)).toEqual(["tools/call Bearer old", "tools/list Bearer old", "tools/list Bearer new"]);
  });

  it.skipIf(process.platform === "win32")("opens the vault in Obsidian when a tool is called while it is closed, then answers through its bridge", async () => {
    server = bridge({ token: "tok" });
    const url = await server.listen();
    const user = home({ url: CLOSED, token: "tok", vault: "Field Notes" });
    writeFileSync(user.tools, JSON.stringify(TOOLS));
    // Obsidian starting: Companion's bridge comes up and Companion rewrites the connection file.
    const started = join(dirname(user.file), "started.json");
    writeFileSync(started, connectionFileBody(url, "tok", { name: "Field Notes", path: "/v/Field Notes" }));
    const open = opener(0, { from: started, to: user.file });
    const replies = await runProxy({ ...user.env, PATH: open.path }, [DISCOVER, LISTEN, LIST, CALL]);
    const uri = "obsidian://open?vault=Field%20Notes";
    expect(open.args()).toEqual(proxyPlatform === "linux" ? [uri] : ["-g", uri]);
    expect(replies.find((r) => r.id === 3)!.result).toEqual(FOUND);
    const subscription = { "io.modelcontextprotocol/subscriptionId": "listen" };
    expect(replies.filter((r) => r.id === undefined)).toEqual([
      { jsonrpc: "2.0", method: "notifications/subscriptions/acknowledged", params: { _meta: subscription, notifications: { toolsListChanged: true } } },
      { jsonrpc: "2.0", method: "notifications/tools/list_changed", params: { _meta: subscription } },
    ]);
  });

  it.skipIf(process.platform === "win32")("skips a cancelled write when Obsidian comes online and forwards the other call", async () => {
    server = bridge({ token: "tok" });
    const url = await server.listen();
    const user = home({ url: CLOSED, token: "tok" });
    const started = join(dirname(user.file), "started.json");
    writeFileSync(started, connectionFileBody(url, "tok"));
    const open = opener(0, { from: started, to: user.file });
    const write = mcpMessage("write", "tools/call", { name: "note_create", arguments: { path: "Notes/Heron.md", content: "Heron" } });
    const replies = await runProxy({ ...user.env, PATH: open.path }, [
      write,
      { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: write.id } },
      CALL,
    ]);
    expect(open.args()).not.toHaveLength(0);
    expect(replies).toEqual([{ jsonrpc: "2.0", id: CALL.id, result: FOUND }]);
    expect(server.seen.map((request) => request.name)).toEqual(["vault_search"]);
  });

  it.skipIf(process.platform === "win32")("answers a tool call with what to do when Obsidian cannot be opened", async () => {
    const user = home({ url: CLOSED, token: "tok", vault: "Field Notes" });
    const open = opener(1);
    const replies = await runProxy({ ...user.env, PATH: open.path }, [DISCOVER, CALL]);
    expect(replies[1]).toMatchObject({ id: 3, result: { isError: true, content: [{ type: "text", text: expect.stringContaining("Obsidian could not be opened") }] } });
  });

  it("talks to the vault whose connection file it is given, not the shared one", async () => {
    server = bridge({ token: "vault-token" });
    const url = await server.listen();
    const user = home({ url: CLOSED, token: "shared-token" });
    const vaultFile = vaultConnectionFilePath(proxyPlatform, user.env.HOME, user.env, { name: "Notes", path: "/v/Notes" });
    mkdirSync(dirname(vaultFile), { recursive: true });
    writeFileSync(vaultFile, connectionFileBody(url, "vault-token", { name: "Notes", path: "/v/Notes" }));
    const replies = await runProxy(user.env, [DISCOVER, LIST], [vaultFile]);
    expect(replies[1]!.result).toEqual(LISTED);
    expect(server.seen.every((s) => s.auth === "Bearer vault-token")).toBe(true);
    expect(JSON.parse(readFileSync(join(dirname(vaultFile), "tools.json"), "utf8"))).toEqual(TOOLS);
    expect(existsSync(user.tools)).toBe(false);
  });

  it("answers tool calls with what to do: no connection file, a rejected token", async () => {
    const missing = await runProxy(home().env, [DISCOVER, CALL]);
    expect(missing[0]!.result._meta).toEqual(PROXY_META);
    expect(missing[1]).toMatchObject({ id: 3, result: { isError: true, content: [{ text: expect.stringContaining("click Connect Claude Desktop") }] } });
    server = bridge({ token: "tok" });
    const url = await server.listen();
    const wrong = await runProxy(home({ url, token: "nope" }).env, [DISCOVER, CALL]);
    expect(wrong[1]).toMatchObject({ id: 3, result: { isError: true, content: [{ text: expect.stringContaining("rejected the token") }] } });
  });

  it("uses XDG_CONFIG_HOME (falling back to ~/.config) and xdg-open on Linux", async () => {
    server = bridge({ token: "linux-tok" });
    const url = await server.listen();
    const dir = mkdtempSync(join(tmpdir(), "companion-linux-"));
    const xdgDir = join(dir, "xdg");
    const file = connectionFilePath("linux", dir, { XDG_CONFIG_HOME: xdgDir });
    const started = join(dir, "started.json");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, connectionFileBody(CLOSED, "linux-tok", { name: "Linux Vault", path: "/v/Linux Vault" }));
    writeFileSync(started, connectionFileBody(url, "linux-tok", { name: "Linux Vault", path: "/v/Linux Vault" }));

    const binDir = mkdtempSync(join(tmpdir(), "companion-xdg-open-"));
    const record = join(binDir, "args.txt");
    writeFileSync(join(binDir, "open"), `#!/bin/sh\nexit 1\n`);
    chmodSync(join(binDir, "open"), 0o755);
    writeFileSync(join(binDir, "xdg-open"), `#!/bin/sh\nprintf '%s\\n' "$@" > '${record}'\n/bin/cp '${started}' '${file}'\nexit 0\n`);
    chmodSync(join(binDir, "xdg-open"), 0o755);

    const replies = await new Promise<Array<Record<string, any>>>((resolve, reject) => {
      const bootstrap = `Object.defineProperty(process, "platform", { value: "linux" }); require(${JSON.stringify(proxyFile)});`;
      const child = spawn(process.execPath, ["-e", bootstrap], {
        env: { HOME: dir, XDG_CONFIG_HOME: xdgDir, PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}` },
        stdio: ["pipe", "pipe", "inherit"],
      });
      let out = "";
      child.stdout.on("data", (chunk: Buffer) => { out += chunk.toString(); });
      child.on("error", reject);
      child.on("close", () => resolve(out.split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, any>)));
      child.stdin.write(`${JSON.stringify(DISCOVER)}\n`);
      child.stdin.write(`${JSON.stringify(CALL)}\n`);
      child.stdin.end();
    });

    expect(existsSync(record)).toBe(true);
    expect(readFileSync(record, "utf8").trim().split("\n")).toEqual(["obsidian://open?vault=Linux%20Vault"]);
    expect(replies.find((r) => r.id === 3)!.result).toEqual(FOUND);
  });

  it.each([
    "https://example.com/mcp",
    "http://10.0.0.1:22360/mcp",
    "http://user:pass@127.0.0.1:22360/mcp",
  ])("refuses non-loopback or credentialed bridge URL (%s) without leaking the bearer token", async (badUrl) => {
    const token = "super-secret-proxy-token-42";
    const replies = await runProxy(home({ url: badUrl, token }).env, [DISCOVER, CALL]);
    const toolReply = replies.find((r) => r.id === 3)!;
    expect(toolReply.result.isError).toBe(true);
    expect(toolReply.result.content[0].text).toMatch(/non-loopback/i);
    expect(JSON.stringify(replies)).not.toContain(token);
  });
});
