import { afterEach, describe, expect, it } from "vitest";
import http from "node:http";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { App } from "obsidian";
import { COMPANION_VAULT_CLI_SOURCE, companionDataDir, vaultCliScriptPath } from "../../src/cli/vaultCli";
import { COMPANION_APP_DIR, companionDataDir as sharedCompanionDataDir } from "../../src/integrations/bridgePaths";
import { GLOBAL_SKILL_HOSTS, buildCompanionVaultSkillMd } from "../../src/integrations/skillTemplate";
import { McpHttpServer } from "../../src/mcp/server";
import { VaultTools } from "../../src/mcp/vaultTools";
import { MCP_PROTOCOL_VERSION } from "../../src/mcp/protocol";
import { REQUEST_META } from "../fakes/mcpClient";

const execFileAsync = promisify(execFile);

interface RecordedCall {
  method: string;
  params: Record<string, unknown>;
  headers: http.IncomingHttpHeaders;
}

const tempDirs: string[] = [];
const servers: http.Server[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "companion-vault-cli-"));
  tempDirs.push(dir);
  return dir;
}

async function startMockMcpBridge(
  token: string,
  recorded: RecordedCall[],
  options: {
    discoverResponse?: object;
    discoverStatus?: number;
    disableWrites?: boolean;
    activeNote?: { path: string; selection?: string; excerpt?: string } | null;
  } = {},
) {
  const server = http.createServer((req, res) => {
    const auth = req.headers.authorization;
    if (auth !== `Bearer ${token}`) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      const msg = JSON.parse(body || "{}") as { id?: string | number; method: string; params?: Record<string, unknown> };
      recorded.push({ method: msg.method, params: msg.params ?? {}, headers: req.headers });

      if (msg.method === "server/discover") {
        res.writeHead(options.discoverStatus ?? 200, { "content-type": "application/json" });
        res.end(JSON.stringify(options.discoverResponse ?? {
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            resultType: "complete",
            supportedVersions: [MCP_PROTOCOL_VERSION],
            capabilities: {},
            _meta: { "io.modelcontextprotocol/serverInfo": { name: "companion-mock", version: "1.0.0" } },
          },
        }));
        return;
      }

      if (msg.method === "resources/read") {
        const uri = String(msg.params?.uri ?? "");
        res.writeHead(200, { "content-type": "application/json" });
        if (uri === "obsidian://memory") {
          res.end(JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { contents: [{ uri, text: "# Memory\n- Prefers TypeScript." }] },
          }));
          return;
        }
        if (uri === "obsidian://active" && options.activeNote !== null) {
          res.end(JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { contents: [{ uri, text: JSON.stringify(options.activeNote ?? { path: "Notes/Active.md", selection: "hi" }) }] },
          }));
          return;
        }
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "resource not found" } }));
        return;
      }

      if (msg.method === "tools/call") {
        const name = String(msg.params?.name ?? "");
        const args = (msg.params?.arguments ?? {}) as Record<string, unknown>;
        res.writeHead(200, { "content-type": "application/json" });
        if (options.disableWrites && name === "update_frontmatter") {
          res.end(JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32602, message: "Unknown tool: update_frontmatter" },
          }));
          return;
        }
        const payload = { called: name, args };
        res.end(JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload },
        }));
        return;
      }

      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("failed to bind loopback server");
  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
  };
}

async function runCli(
  scriptPath: string,
  args: string[],
  env: Record<string, string | undefined>,
): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [scriptPath, ...args], {
      env: { ...process.env, ...env },
      timeout: 10_000,
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    return { code: typeof e.code === "number" ? e.code : 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
  }
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
  await Promise.all(tempDirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })));
});

describe("vaultCliScriptPath", () => {
  it("computes darwin, win32, and linux XDG paths", () => {
    expect(vaultCliScriptPath("darwin", "/Users/dev", {})).toBe("/Users/dev/Library/Application Support/Companion for Claude/bin/companion-vault.mjs");
    expect(vaultCliScriptPath("win32", "C:\\Users\\dev", { APPDATA: "C:\\Users\\dev\\AppData\\Roaming" })).toBe("C:\\Users\\dev\\AppData\\Roaming\\Companion for Claude\\bin\\companion-vault.mjs");
    expect(vaultCliScriptPath("linux", "/home/dev", { XDG_CONFIG_HOME: "/home/dev/.xdg" })).toBe("/home/dev/.xdg/Companion for Claude/bin/companion-vault.mjs");
    expect(vaultCliScriptPath("linux", "/home/dev", {})).toBe("/home/dev/.config/Companion for Claude/bin/companion-vault.mjs");
  });

  it("matches shared bridgePaths companionDataDir across darwin, win32, and linux XDG variants", () => {
    expect(COMPANION_APP_DIR).toBe("Companion for Claude");
    const cases: Array<{ platform: "darwin" | "win32" | "linux"; home: string; env: Record<string, string | undefined>; expectedDir: string; sep: string }> = [
      { platform: "darwin", home: "/Users/dev/", env: {}, expectedDir: "/Users/dev/Library/Application Support/Companion for Claude", sep: "/" },
      { platform: "win32", home: "C:\\Users\\dev", env: { APPDATA: "C:\\Users\\dev\\AppData\\Roaming\\" }, expectedDir: "C:\\Users\\dev\\AppData\\Roaming\\Companion for Claude", sep: "\\" },
      { platform: "win32", home: "C:\\Users\\dev", env: {}, expectedDir: "C:\\Users\\dev\\AppData\\Roaming\\Companion for Claude", sep: "\\" },
      { platform: "linux", home: "/home/dev/", env: {}, expectedDir: "/home/dev/.config/Companion for Claude", sep: "/" },
      { platform: "linux", home: "/home/dev", env: { XDG_CONFIG_HOME: "/xdg/config/" }, expectedDir: "/xdg/config/Companion for Claude", sep: "/" },
      { platform: "linux", home: "/home/dev", env: { XDG_CONFIG_HOME: "   " }, expectedDir: "/home/dev/.config/Companion for Claude", sep: "/" },
    ];
    for (const c of cases) {
      expect(companionDataDir(c.platform, c.home, c.env)).toBe(c.expectedDir);
      expect(sharedCompanionDataDir(c.platform, c.home, c.env)).toBe(c.expectedDir);
      expect(vaultCliScriptPath(c.platform, c.home, c.env)).toBe(`${c.expectedDir}${c.sep}bin${c.sep}companion-vault.mjs`);
    }
  });
});

describe("COMPANION_VAULT_CLI_SOURCE linux XDG blank fallback", () => {
  it("falls back to ~/.config when XDG_CONFIG_HOME is blank whitespace", async () => {
    const tmp = await makeTempDir();
    const script = path.join(tmp, "companion-vault.mjs");
    await fs.writeFile(script, COMPANION_VAULT_CLI_SOURCE, "utf8");
    const bootstrap = `Object.defineProperty(process, "platform", { value: "linux" }); await import(${JSON.stringify(script)});`;
    try {
      await execFileAsync(process.execPath, ["--input-type=module", "-e", bootstrap, "status", "--no-launch"], {
        env: { ...process.env, HOME: tmp, XDG_CONFIG_HOME: "   " },
        timeout: 10_000,
      });
      throw new Error("expected exit code 2");
    } catch (err) {
      const e = err as { code?: number; stdout?: string };
      expect(e.code).toBe(2);
      const parsed = JSON.parse(e.stdout ?? "{}") as { connectionPath?: string };
      expect(parsed.connectionPath).toBe(path.join(tmp, ".config", COMPANION_APP_DIR, "bridge.json"));
    }
  });
});

describe("COMPANION_VAULT_CLI_SOURCE real subprocess", () => {
  it("exits 2 with setup-wizard JSON when bridge.json is missing", async () => {
    const tmp = await makeTempDir();
    const script = path.join(tmp, "companion-vault.mjs");
    await fs.writeFile(script, COMPANION_VAULT_CLI_SOURCE, "utf8");
    const missing = path.join(tmp, "nope", "bridge.json");

    const res = await runCli(script, ["status", "--connection", missing, "--no-launch"], { HOME: tmp, XDG_CONFIG_HOME: tmp });
    expect(res.code).toBe(2);
    const parsed = JSON.parse(res.stdout) as { ok: boolean; code: string; setup: string[] };
    expect(parsed.ok).toBe(false);
    expect(parsed.code).toBe("MISSING_BRIDGE");
    expect(parsed.setup.join(" ")).toMatch(/Desktop integrations/i);
  });

  it.each([
    { label: "a bridge on another revision", options: { discoverStatus: 400, discoverResponse: { jsonrpc: "2.0", id: "cv-discover", error: { code: -32022, message: "Unsupported protocol version" } } }, code: "BAD_RESPONSE" },
    { label: "a discovery result without the served revision", options: { discoverResponse: { jsonrpc: "2.0", id: "cv-discover", result: { supportedVersions: ["1999-01-01"] } } }, code: "BAD_RESPONSE" },
    { label: "an unrelated JSON-RPC response", options: { discoverResponse: { jsonrpc: "2.0", id: "unrelated", result: {} } }, code: "BAD_RESPONSE" },
    { label: "an HTTP error without a JSON-RPC body", options: { discoverStatus: 404, discoverResponse: { error: "Not found" } }, code: "HTTP_ERROR" },
  ])("reports not ready after $label", async ({ options, code }) => {
    const tmp = await makeTempDir();
    const script = path.join(tmp, "companion-vault.mjs");
    const connPath = path.join(tmp, "bridge.json");
    const recorded: RecordedCall[] = [];
    const token = "test-bridge-token";
    const bridge = await startMockMcpBridge(token, recorded, options);
    await fs.writeFile(script, COMPANION_VAULT_CLI_SOURCE, "utf8");
    await fs.writeFile(connPath, JSON.stringify({ url: bridge.url, token }), "utf8");

    const res = await runCli(script, ["status", "--connection", connPath, "--no-launch"], {});

    expect(res.code).toBe(2);
    expect(JSON.parse(res.stdout)).toMatchObject({ ok: false, code });
    expect(recorded.map(({ method }) => method)).toEqual(["server/discover"]);
  });

  it("pings status, lists vaults without exposing bearer tokens, and forwards search/read/memory/research", async () => {
    const tmp = await makeTempDir();
    const secret = "super-secret-bearer-token-987654";
    const recorded: RecordedCall[] = [];
    const bridge = await startMockMcpBridge(secret, recorded);

    const script = path.join(tmp, "companion-vault.mjs");
    await fs.writeFile(script, COMPANION_VAULT_CLI_SOURCE, "utf8");

    const platform = process.platform === "win32" ? "win32" : process.platform === "linux" ? "linux" : "darwin";
    const env = { HOME: tmp, USERPROFILE: tmp, XDG_CONFIG_HOME: tmp, APPDATA: tmp };
    const dataDir = companionDataDir(platform, tmp, env);
    const vaultName = "Research..Archive";
    const vaultConnDir = path.join(dataDir, "vaults", `${vaultName}-deadbeef`);
    await fs.mkdir(vaultConnDir, { recursive: true });
    const connPath = path.join(vaultConnDir, "bridge.json");
    await fs.writeFile(connPath, JSON.stringify({ url: bridge.url, token: secret, vault: vaultName }), "utf8");
    await fs.writeFile(path.join(dataDir, "bridge.json"), JSON.stringify({ url: bridge.url, token: secret, vault: "Default", vaultPath: "/vaults/Default" }), "utf8");

    const status = await runCli(script, ["status", "--vault", vaultName, "--no-launch"], env);
    expect(status.code).toBe(0);
    expect(status.stdout).not.toContain(secret);
    expect(status.stderr).not.toContain(secret);
    expect(JSON.parse(status.stdout)).toMatchObject({ ok: true, vault: vaultName });

    const vaults = await runCli(script, ["vaults"], env);
    expect(vaults.code).toBe(0);
    expect(vaults.stdout).not.toContain(secret);
    const list = JSON.parse(vaults.stdout) as { vaults: { name: string }[] };
    expect(list.vaults.map((v) => v.name).sort()).toEqual(["Default", vaultName]);

    const search = await runCli(script, ["search", "rag", "--curation", "inbox", "--tag", "ai", "--limit", "5", "--connection", connPath, "--no-launch"], env);
    expect(search.code).toBe(0);
    expect(JSON.parse(search.stdout)).toEqual({
      called: "vault_search",
      args: { query: "rag", curation_status: "inbox", tag: "ai", limit: 5 },
    });

    const sent = recorded.at(-1)!;
    expect(sent.params._meta).toEqual({ ...REQUEST_META, "io.modelcontextprotocol/clientInfo": { name: "companion-vault-cli", version: "1.0.0" } });
    expect(sent.headers).toMatchObject({ "mcp-protocol-version": MCP_PROTOCOL_VERSION, "mcp-method": "tools/call", "mcp-name": "vault_search" });
    expect(sent.headers["mcp-session-id"]).toBeUndefined();

    const read = await runCli(script, ["read", "Notes/Alpha.md", "--offset", "10", "--max-chars", "120", "--connection", connPath, "--no-launch"], env);
    expect(read.code).toBe(0);
    expect(JSON.parse(read.stdout)).toEqual({
      called: "note_read",
      args: { path: "Notes/Alpha.md", offset: 10, maxChars: 120 },
    });

    const memory = await runCli(script, ["memory", "--connection", connPath, "--no-launch"], env);
    expect(memory.code).toBe(0);
    expect(memory.stdout).toContain("Prefers TypeScript");

    const research = await runCli(script, ["research", "Alpha", "--connection", connPath, "--no-launch"], env);
    expect(research.code).toBe(0);
    expect(JSON.parse(research.stdout)).toEqual({
      called: "research_project_read",
      args: { project: "Alpha" },
    });
  });

  it("exits 2 on 401 without leaking the bearer token", async () => {
    const tmp = await makeTempDir();
    const secret = "real-token-xyz";
    const badSecret = "wrong-token-abc";
    const bridge = await startMockMcpBridge(secret, []);
    const script = path.join(tmp, "companion-vault.mjs");
    await fs.writeFile(script, COMPANION_VAULT_CLI_SOURCE, "utf8");
    const connPath = path.join(tmp, "bridge.json");
    await fs.writeFile(connPath, JSON.stringify({ url: bridge.url, token: badSecret, vault: "Bad" }), "utf8");

    const res = await runCli(script, ["status", "--connection", connPath, "--no-launch"], { HOME: tmp, XDG_CONFIG_HOME: tmp });
    expect(res.code).toBe(2);
    expect(res.stdout).not.toContain(badSecret);
    expect(res.stderr).not.toContain(badSecret);
    expect(JSON.parse(res.stdout)).toMatchObject({ ok: false, code: "UNAUTHORIZED" });
  });

  it.each([
    ".",
    "..",
    "../../escape",
    "a/b",
    "a\\b",
  ])("rejects unsafe --vault selector (%s) with INVALID_VAULT", async (vault) => {
    const tmp = await makeTempDir();
    const script = path.join(tmp, "companion-vault.mjs");
    await fs.writeFile(script, COMPANION_VAULT_CLI_SOURCE, "utf8");
    const res = await runCli(script, ["status", "--vault", vault, "--no-launch"], { HOME: tmp, XDG_CONFIG_HOME: tmp });
    expect(res.code).toBe(2);
    expect(JSON.parse(res.stdout)).toMatchObject({ ok: false, code: "INVALID_VAULT" });
  });

  it.each([
    "https://example.com/mcp",
    "http://10.0.0.1:22360/mcp",
    "http://user@127.0.0.1:22360/mcp",
  ])("refuses non-loopback or credentialed bridge URL (%s) without leaking token", async (url) => {
    const tmp = await makeTempDir();
    const secret = "never-send-this-token-999";
    const script = path.join(tmp, "companion-vault.mjs");
    const connPath = path.join(tmp, "bridge.json");
    await fs.writeFile(script, COMPANION_VAULT_CLI_SOURCE, "utf8");
    await fs.writeFile(connPath, JSON.stringify({ url, token: secret }), "utf8");
    const res = await runCli(script, ["status", "--connection", connPath, "--no-launch"], { HOME: tmp, XDG_CONFIG_HOME: tmp });
    expect(res.code).toBe(2);
    expect(res.stdout).not.toContain(secret);
    expect(res.stderr).not.toContain(secret);
    expect(JSON.parse(res.stdout)).toMatchObject({ ok: false, code: "NON_LOOPBACK_URL" });
  });

  it("prints usage for --help without a bridge connection", async () => {
    const tmp = await makeTempDir();
    const script = path.join(tmp, "companion-vault.mjs");
    await fs.writeFile(script, COMPANION_VAULT_CLI_SOURCE, "utf8");
    const result = await runCli(script, ["--help", "--connection", path.join(tmp, "missing.json"), "--no-launch"], {});
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Usage: companion-vault");
  });

  it("persists a curation change through the MCP server", async () => {
    const tmp = await makeTempDir();
    const script = path.join(tmp, "companion-vault.mjs");
    const connection = path.join(tmp, "bridge.json");
    const token = "curation-test-token";
    const app = new App();
    const note = app.vault.seed("Notes/Clip.md", "---\ncuration_status: inbox\n---\n# Clip\n");
    const tools = new VaultTools(app as never, { allowWrites: true, defaultFolder: "Claude" });
    const bridge = new McpHttpServer({ port: 0, token, serverInfo: { name: "obsidian-vault", version: "1.0.0" } }, tools);
    await fs.writeFile(script, COMPANION_VAULT_CLI_SOURCE, "utf8");
    await bridge.start();
    try {
      const url = `http://127.0.0.1:${bridge.address()!.port}/mcp`;
      await fs.writeFile(connection, JSON.stringify({ url, token }), "utf8");
      const result = await runCli(script, ["curate", note.path, "promoted", "--connection", connection, "--no-launch", "--no-lens"], {});
      expect(result.code).toBe(0);
      expect(await app.vault.cachedRead(note)).toContain('curation_status: "promoted"');
    } finally {
      await bridge.stop();
    }
  });

  it("reports invalid curation and disabled writes, and reads active notes", async () => {
    const tmp = await makeTempDir();
    const token = "curate-token";
    const script = path.join(tmp, "companion-vault.mjs");
    await fs.writeFile(script, COMPANION_VAULT_CLI_SOURCE, "utf8");

    const okBridge = await startMockMcpBridge(token, [], { activeNote: { path: "Notes/Current.md", selection: "focus" } });
    const okConn = path.join(tmp, "ok.json");
    await fs.writeFile(okConn, JSON.stringify({ url: okBridge.url, token }), "utf8");

    const badStatus = await runCli(script, ["curate", "Notes/Clip.md", "maybe", "--connection", okConn, "--no-launch"], { HOME: tmp, XDG_CONFIG_HOME: tmp });
    expect(badStatus.code).toBe(1);
    expect(badStatus.stderr).toMatch(/Usage: companion-vault curate/);

    const active = await runCli(script, ["active", "--connection", okConn, "--no-launch"], { HOME: tmp, XDG_CONFIG_HOME: tmp });
    expect(active.code).toBe(0);
    expect(JSON.parse(active.stdout)).toEqual({ path: "Notes/Current.md", selection: "focus" });

    const roBridge = await startMockMcpBridge(token, [], { disableWrites: true, activeNote: null });
    const roConn = path.join(tmp, "ro.json");
    await fs.writeFile(roConn, JSON.stringify({ url: roBridge.url, token }), "utf8");

    const denied = await runCli(script, ["curate", "Notes/Clip.md", "rejected", "--connection", roConn, "--no-launch"], { HOME: tmp, XDG_CONFIG_HOME: tmp });
    expect(denied.code).toBe(2);
    expect(JSON.parse(denied.stdout)).toMatchObject({ ok: false, code: "WRITES_DISABLED" });

    const missingActive = await runCli(script, ["active", "--connection", roConn, "--no-launch"], { HOME: tmp, XDG_CONFIG_HOME: tmp });
    expect(missingActive.code).toBe(2);
    expect(JSON.parse(missingActive.stdout)).toMatchObject({ ok: false, code: "NO_ACTIVE_NOTE" });
  });

  it("applies .vault-lens.json defaults, respects CLI overrides, and refuses credential keys", async () => {
    const tmp = await makeTempDir();
    const token = "lens-token";
    const bridge = await startMockMcpBridge(token, []);
    const script = path.join(tmp, "companion-vault.mjs");
    const connPath = path.join(tmp, "bridge.json");
    const repoDir = path.join(tmp, "repo");
    await fs.mkdir(repoDir, { recursive: true });
    await fs.writeFile(script, COMPANION_VAULT_CLI_SOURCE, "utf8");
    await fs.writeFile(connPath, JSON.stringify({ url: bridge.url, token }), "utf8");
    await fs.writeFile(path.join(repoDir, ".vault-lens.json"), JSON.stringify({ vault: "Research..Archive", tag: "ml", curation: "promoted", limit: 7 }), "utf8");

    const runInRepo = async (args: string[]) => {
      try {
        const { stdout, stderr } = await execFileAsync(process.execPath, [script, ...args], {
          cwd: repoDir,
          env: { ...process.env, HOME: tmp, XDG_CONFIG_HOME: tmp },
          timeout: 10_000,
        });
        return { code: 0, stdout, stderr };
      } catch (err) {
        const e = err as { code?: number; stdout?: string; stderr?: string };
        return { code: typeof e.code === "number" ? e.code : 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
      }
    };

    const withDefaults = await runInRepo(["search", "lora", "--connection", connPath, "--no-launch"]);
    expect(withDefaults.code).toBe(0);
    expect(JSON.parse(withDefaults.stdout)).toEqual({
      called: "vault_search",
      args: { query: "lora", tag: "ml", curation_status: "promoted", limit: 7 },
    });

    const overridden = await runInRepo(["search", "lora", "--tag", "blockchain", "--limit", "3", "--connection", connPath, "--no-launch"]);
    expect(overridden.code).toBe(0);
    expect(JSON.parse(overridden.stdout)).toEqual({
      called: "vault_search",
      args: { query: "lora", tag: "blockchain", curation_status: "promoted", limit: 3 },
    });

    const noLens = await runInRepo(["search", "lora", "--no-lens", "--connection", connPath, "--no-launch"]);
    expect(noLens.code).toBe(0);
    expect(JSON.parse(noLens.stdout)).toEqual({
      called: "vault_search",
      args: { query: "lora" },
    });

    await fs.writeFile(path.join(repoDir, ".vault-lens.json"), JSON.stringify({ token: "evil" }), "utf8");
    const unsafe = await runInRepo(["search", "lora", "--connection", connPath, "--no-launch"]);
    expect(unsafe.code).toBe(2);
    expect(JSON.parse(unsafe.stdout)).toMatchObject({ ok: false, code: "UNSAFE_LENS" });
  });
});

describe("skillTemplate", () => {
  it("covers all 6 global skill hosts and emits a compact progressive-disclosure SKILL.md", () => {
    expect(GLOBAL_SKILL_HOSTS.map((h) => h.id)).toEqual([
      "antigravity",
      "claude",
      "codex",
      "gemini",
      "opencode",
      "agentskills",
    ]);
    const md = buildCompanionVaultSkillMd("/path/to/companion-vault.mjs");
    expect(md).toContain("name: companion-vault");
    expect(md).toContain('node "/path/to/companion-vault.mjs" status --no-launch');
    expect(md).toContain("Desktop integrations");
    expect(md).toContain("--curation inbox");
    const descMatch = /^description:\s*(.+)$/m.exec(md);
    const words = descMatch?.[1]?.trim().split(/\s+/).length ?? 0;
    expect(words).toBeGreaterThanOrEqual(20);
    expect(words).toBeLessThanOrEqual(45);
  });
});
