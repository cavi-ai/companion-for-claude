import { describe, expect, it, vi } from "vitest";

const { requestUrlMock } = vi.hoisted(() => ({ requestUrlMock: vi.fn() }));
vi.mock("obsidian", async (importOriginal) => {
  const actual = await importOriginal<typeof import("obsidian")>();
  return { ...actual, requestUrl: requestUrlMock };
});

import { ExternalMcpManager, splitArgs } from "../../src/mcp/externalManager";
import ClaudeCompanionPlugin from "../../src/main";
import { setMcpToken } from "../../src/secrets/externalMcp";
import type { McpTransport } from "../../src/mcp/client";
import type { McpServerConfig } from "../../src/types";

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void;
  return { promise: new Promise<T>((done) => { resolve = done; }), resolve };
}

const config = (url: string): McpServerConfig => ({
  name: "docs",
  enabled: true,
  transport: "http",
  url,
  command: "",
  args: "",
});

function connection(label: string) {
  return {
    exposedAs: "docs",
    tools: [{ name: "search", description: "Search", inputSchema: { type: "object" } }],
    session: {
      close: vi.fn().mockResolvedValue(undefined),
      callTool: vi.fn().mockResolvedValue({ text: label, isError: false }),
    },
  };
}

const namedConfig = (name: string, url: string): McpServerConfig => ({ ...config(url), name });

function replaceConnect(manager: ExternalMcpManager, implementation: (config: McpServerConfig) => Promise<ReturnType<typeof connection>>) {
  const seam = manager as unknown as { connect(config: McpServerConfig): Promise<ReturnType<typeof connection>> };
  return vi.spyOn(seam, "connect").mockImplementation(implementation);
}

describe("ExternalMcpManager lifecycle", () => {
  it("coalesces concurrent discovery for the same server into one session", async () => {
    const gate = deferred<ReturnType<typeof connection>>();
    const manager = new ExternalMcpManager(() => [config("https://one.test/mcp")]);
    const connect = replaceConnect(manager, () => gate.promise);

    const first = manager.servers();
    const second = manager.servers();
    await vi.waitFor(() => expect(connect).toHaveBeenCalled());
    gate.resolve(connection("one"));
    await Promise.all([first, second]);

    expect(connect).toHaveBeenCalledOnce();
  });

  it("closes a session that finishes connecting after close begins", async () => {
    const gate = deferred<ReturnType<typeof connection>>();
    const conn = connection("late");
    const manager = new ExternalMcpManager(() => [config("https://one.test/mcp")]);
    const connect = replaceConnect(manager, () => gate.promise);

    const discovery = manager.servers();
    await vi.waitFor(() => expect(connect).toHaveBeenCalledOnce());
    const closing = manager.close();
    gate.resolve(conn);
    await Promise.all([discovery, closing]);

    expect(conn.session.close).toHaveBeenCalledOnce();
    await expect(manager.call("mcp__docs__search", {})).rejects.toThrow(/not connected/i);
  });

  it("does not reuse discovery that started before a token rotation", async () => {
    const server = config("https://one.test/mcp");
    const manager = new ExternalMcpManager(() => [server]);
    const pending = deferred<ReturnType<typeof connection>>();
    const stale = connection("stale");
    replaceConnect(manager, async () => connection("fresh")).mockReturnValueOnce(pending.promise);

    const discovery = manager.servers();
    manager.invalidate(server.name);
    const next = manager.servers();
    pending.resolve(stale);
    await Promise.all([discovery, next]);

    expect(stale.session.close).toHaveBeenCalledOnce();
    await expect(manager.call("mcp__docs__search", {})).resolves.toBe("fresh");
  });

  it("does not let an old connection overwrite a replacement configuration", async () => {
    let configs = [config("https://old.test/mcp")];
    const oldGate = deferred<ReturnType<typeof connection>>();
    const newGate = deferred<ReturnType<typeof connection>>();
    const oldConn = connection("old");
    const newConn = connection("new");
    const manager = new ExternalMcpManager(() => configs);
    const connect = replaceConnect(manager, (next) => next.url.includes("old") ? oldGate.promise : newGate.promise);

    const oldDiscovery = manager.servers();
    await vi.waitFor(() => expect(connect).toHaveBeenCalledOnce());
    const closing = manager.close();
    configs = [config("https://new.test/mcp")];
    const newDiscovery = manager.servers();
    await vi.waitFor(() => expect(connect).toHaveBeenCalledTimes(2));
    newGate.resolve(newConn);
    await newDiscovery;
    oldGate.resolve(oldConn);
    await Promise.all([oldDiscovery, closing]);

    await expect(manager.call("mcp__docs__search", {})).resolves.toBe("new");
    expect(oldConn.session.close).toHaveBeenCalledOnce();
  });

  it("does not publish a settings test connection that completes after close", async () => {
    const gate = deferred<ReturnType<typeof connection>>();
    const conn = connection("late test");
    const manager = new ExternalMcpManager(() => []);
    const connect = replaceConnect(manager, () => gate.promise);

    const testing = manager.test(config("https://one.test/mcp"));
    await vi.waitFor(() => expect(connect).toHaveBeenCalledOnce());
    const closing = manager.close();
    gate.resolve(conn);
    await Promise.all([testing, closing]);

    expect(conn.session.close).toHaveBeenCalledOnce();
    await expect(manager.call("mcp__docs__search", {})).rejects.toThrow(/not connected/i);
  });

  it("does not let an older discovery overwrite a fresh settings test session", async () => {
    const discoveryGate = deferred<ReturnType<typeof connection>>();
    const testGate = deferred<ReturnType<typeof connection>>();
    const discovered = connection("discovered");
    const tested = connection("tested");
    const manager = new ExternalMcpManager(() => [config("https://one.test/mcp")]);
    let calls = 0;
    const connect = replaceConnect(manager, () => calls++ === 0 ? discoveryGate.promise : testGate.promise);

    const discovery = manager.servers();
    await vi.waitFor(() => expect(connect).toHaveBeenCalledOnce());
    const testing = manager.test(config("https://one.test/mcp"));
    await vi.waitFor(() => expect(connect).toHaveBeenCalledTimes(2));
    testGate.resolve(tested);
    await testing;
    discoveryGate.resolve(discovered);
    await discovery;

    await expect(manager.call("mcp__docs__search", {})).resolves.toBe("tested");
    expect(discovered.session.close).toHaveBeenCalledOnce();
  });

  it("does not let testing serverA cancel an unrelated in-flight ensure for serverB", async () => {
    const gateB = deferred<ReturnType<typeof connection>>();
    const gateTestA = deferred<ReturnType<typeof connection>>();
    const connB = { ...connection("from-b"), exposedAs: "beta" };
    const connA = { ...connection("from-a"), exposedAs: "alpha" };
    const manager = new ExternalMcpManager(() => [
      namedConfig("beta", "https://b.test/mcp"),
    ]);
    const connect = replaceConnect(manager, (cfg) => cfg.name === "beta" ? gateB.promise : gateTestA.promise);

    const discoveryB = manager.servers();
    await vi.waitFor(() => expect(connect).toHaveBeenCalledTimes(1));
    const testingA = manager.test(namedConfig("alpha", "https://a.test/mcp"));
    await vi.waitFor(() => expect(connect).toHaveBeenCalledTimes(2));
    gateTestA.resolve(connA);
    const resultA = await testingA;
    gateB.resolve(connB);
    const serversB = await discoveryB;

    expect(resultA.ok).toBe(true);
    expect(serversB).toHaveLength(1);
    expect(serversB[0]?.server).toBe("beta");
    expect(connB.session.close).not.toHaveBeenCalled();
    await expect(manager.call("mcp__beta__search", {})).resolves.toBe("from-b");
    await expect(manager.call("mcp__alpha__search", {})).resolves.toBe("from-a");
  });

  it("closes the transport when listTools rejects during connect", async () => {
    const close = vi.fn().mockResolvedValue(undefined);
    const transport: McpTransport = {
      send: vi.fn(async (msg: { id?: string | number | null; method: string }) => {
        if (msg.method === "initialize") {
          return { jsonrpc: "2.0" as const, id: msg.id ?? null, result: { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "fake", version: "1" } } };
        }
        if (msg.method === "notifications/initialized") return null;
        throw new Error("tools/list exploded");
      }),
      close,
    };
    const manager = new ExternalMcpManager(
      () => [namedConfig("broken", "https://broken.test/mcp")],
      "1.0.0",
      { createTransport: async () => transport },
    );

    const servers = await manager.servers();
    expect(servers).toEqual([]);
    expect(close).toHaveBeenCalledOnce();
    expect(manager.errorFor("broken")).toContain("tools/list exploded");
  });
});

describe("splitArgs", () => {
  it("preserves quoted paths with spaces, single quotes, and backslash escapes", () => {
    expect(splitArgs("")).toEqual([]);
    expect(splitArgs("   ")).toEqual([]);
    expect(splitArgs(`-y @scope/pkg "/path/with spaces/my vault"`)).toEqual([
      "-y",
      "@scope/pkg",
      "/path/with spaces/my vault",
    ]);
    expect(splitArgs(`'--dir' '/two words/a\\b' "escaped \\"quote\\"" plain\\ space`)).toEqual([
      "--dir",
      "/two words/a\\b",
      `escaped "quote"`,
      "plain space",
    ]);
    expect(splitArgs(`"" ''`)).toEqual(["", ""]);
  });

  it("preserves Windows drive and network paths", () => {
    expect(splitArgs(String.raw`C:\Tools\server.js "C:\Program Files\Server\data" \\share\tools\server.js`)).toEqual([
      String.raw`C:\Tools\server.js`,
      String.raw`C:\Program Files\Server\data`,
      String.raw`\\share\tools\server.js`,
    ]);
  });
});

describe("ExternalMcpManager name routing", () => {
  /** Serve initialize, tools/list and tools/call over the injected HTTP surface. */
  function serveMcp(): void {
    requestUrlMock.mockImplementation(async (req: { body: string }) => {
      const message = JSON.parse(req.body) as { id?: number; method: string };
      if (message.method === "notifications/initialized") return { status: 202, headers: {}, text: "" };
      let result: unknown;
      if (message.method === "initialize") result = { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "fake", version: "1" } };
      else if (message.method === "tools/list") result = { tools: [{ name: "search", description: "Search", inputSchema: { type: "object" } }] };
      else result = { content: [{ type: "text", text: "hit" }], isError: false };
      return {
        status: 200,
        headers: { "content-type": "application/json" },
        text: JSON.stringify({ jsonrpc: "2.0", id: message.id ?? null, result }),
      };
    });
  }

  it("routes a call for a server whose configured name needs sanitizing", async () => {
    serveMcp();
    const manager = new ExternalMcpManager(() => [namedConfig("My Server", "https://one.test/mcp")]);

    const servers = await manager.servers();
    expect(servers[0]?.server).toBe("My-Server");
    // The model calls the sanitized name; it must route back, not throw "not connected".
    await expect(manager.call("mcp__My-Server__search", { q: "x" })).resolves.toBe("hit");
  });

  it("routes a server whose name contains the __ separator without ambiguity", async () => {
    serveMcp();
    const manager = new ExternalMcpManager(() => [namedConfig("my__server", "https://one.test/mcp")]);

    const servers = await manager.servers();
    expect(servers[0]?.server).toBe("my_server");
    await expect(manager.call("mcp__my_server__search", {})).resolves.toBe("hit");
  });

  it("passes resolved headers such as Authorization on HTTP requests", async () => {
    const seenHeaders: Array<Record<string, string>> = [];
    requestUrlMock.mockImplementation(async (req: { body: string; headers?: Record<string, string> }) => {
      seenHeaders.push(req.headers ?? {});
      const message = JSON.parse(req.body) as { id?: number; method: string };
      if (message.method === "notifications/initialized") return { status: 202, headers: {}, text: "" };
      const result = message.method === "initialize"
        ? { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "fake", version: "1" } }
        : message.method === "tools/list"
          ? { tools: [{ name: "search", description: "Search", inputSchema: { type: "object" } }] }
          : { content: [{ type: "text", text: "authed" }], isError: false };
      return {
        status: 200,
        headers: { "content-type": "application/json" },
        text: JSON.stringify({ jsonrpc: "2.0", id: message.id ?? null, result }),
      };
    });

    const manager = new ExternalMcpManager(
      () => [namedConfig("secured", "https://secure.test/mcp")],
      "1.0.0",
      {
        resolveHeaders: (cfg): Record<string, string> => cfg.name === "secured" ? { Authorization: "Bearer secret-tok" } : {},
      },
    );

    await manager.servers();
    await expect(manager.call("mcp__secured__search", {})).resolves.toBe("authed");
    expect(seenHeaders.length).toBeGreaterThan(0);
    for (const h of seenHeaders) {
      expect(h.Authorization).toBe("Bearer secret-tok");
    }
  });

  it("wires plugin.externalMcp() to resolve SecretStorage bearer tokens into authorization headers", async () => {
    const seenHeaders: Array<Record<string, string>> = [];
    requestUrlMock.mockImplementation(async (req: { body: string; headers?: Record<string, string> }) => {
      seenHeaders.push(req.headers ?? {});
      const message = JSON.parse(req.body) as { id?: number; method: string };
      if (message.method === "notifications/initialized") return { status: 202, headers: {}, text: "" };
      const result = message.method === "initialize"
        ? { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "fake", version: "1" } }
        : message.method === "tools/list"
          ? { tools: [{ name: "search", description: "Search", inputSchema: { type: "object" } }] }
          : { content: [{ type: "text", text: "ok" }], isError: false };
      return {
        status: 200,
        headers: { "content-type": "application/json" },
        text: JSON.stringify({ jsonrpc: "2.0", id: message.id ?? null, result }),
      };
    });

    const openCfg = namedConfig("Open Server", "https://open.test/mcp");
    const authedCfg = namedConfig("Authed Server", "https://authed.test/mcp");
    const secretMap = new Map<string, string>();
    const fakePlugin = {
      _externalMcp: null as ExternalMcpManager | null,
      manifest: { version: "1.2.3" },
      settings: { mcpClientServers: [authedCfg, openCfg] },
      secrets: () => ({
        available: () => true,
        get: (id: string) => secretMap.get(id) ?? null,
        set: (id: string, value: string) => { secretMap.set(id, value); return true; },
      }),
    };

    const servers = fakePlugin.settings.mcpClientServers;
    setMcpToken(fakePlugin.secrets(), authedCfg, servers, "  tok-from-keychain  ");
    const manager = ClaudeCompanionPlugin.prototype.externalMcp.call(fakePlugin);
    await manager.servers();
    await expect(manager.call("mcp__Authed-Server__search", {})).resolves.toBe("ok");
    await expect(manager.call("mcp__Open-Server__search", {})).resolves.toBe("ok");

    expect(seenHeaders.some((h) => h.authorization === "Bearer tok-from-keychain")).toBe(true);
    expect(seenHeaders.some((h) => !("authorization" in h))).toBe(true);

    seenHeaders.length = 0;
    setMcpToken(fakePlugin.secrets(), authedCfg, servers, "rotated");
    manager.invalidate(authedCfg.name);
    await manager.servers();
    await manager.call("mcp__Authed-Server__search", {});
    expect(seenHeaders.length).toBeGreaterThan(1);
    for (const h of seenHeaders) expect(h.authorization).toBe("Bearer rotated");

    seenHeaders.length = 0;
    authedCfg.url = "https://other.test/mcp";
    openCfg.authSecretId = "claude-companion-api-key";
    secretMap.set(openCfg.authSecretId, "unrelated");
    await manager.close();
    await manager.servers();
    expect(seenHeaders.length).toBeGreaterThan(0);
    for (const h of seenHeaders) expect(h).not.toHaveProperty("authorization");
  });

  it("times out a tool call whose server never replies, instead of hanging the turn", async () => {
    vi.useFakeTimers();
    try {
      requestUrlMock.mockImplementation(async (req: { body: string }) => {
        const message = JSON.parse(req.body) as { id?: number; method: string };
        if (message.method === "notifications/initialized") return { status: 202, headers: {}, text: "" };
        if (message.method === "initialize") {
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            text: JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "fake", version: "1" } } }),
          };
        }
        if (message.method === "tools/list") {
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            text: JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { tools: [{ name: "search", description: "Search", inputSchema: { type: "object" } }] } }),
          };
        }
        return new Promise(() => {}); // tools/call: server accepts but never replies
      });
      const manager = new ExternalMcpManager(() => [namedConfig("docs", "https://one.test/mcp")]);
      await manager.servers();

      const pending = manager.call("mcp__docs__search", {});
      const assertion = expect(pending).rejects.toThrow(/did not reply to tools\/call within 60s/);
      await vi.advanceTimersByTimeAsync(60_000);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });
});
