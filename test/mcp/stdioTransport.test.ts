import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createStdioMcpTransport } from "../../src/mcp/stdioTransport";

class FakeStdin extends EventEmitter {
  writes: string[] = [];
  failWith: Error | null = null;
  pendingCallbacks: Array<(err?: Error | null) => void> = [];
  deferWrites = false;
  write(chunk: string, cb: (err?: Error | null) => void): boolean {
    this.writes.push(chunk);
    if (this.deferWrites) {
      this.pendingCallbacks.push(cb);
      return true;
    }
    cb(this.failWith);
    return true;
  }
}

class FakeChild extends EventEmitter {
  stdin = new FakeStdin();
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  killed = false;
  killCalls = 0;
  killError: Error | null = null;
  kill(): void {
    this.killCalls++;
    if (this.killError) throw this.killError;
    this.killed = true;
  }
}

interface SpawnCall { command: string; args: string[]; options: { stdio: string[] } }

let child: FakeChild;
let spawned: SpawnCall[];
const host = globalThis as { require?: (m: string) => unknown };
let realRequire: ((m: string) => unknown) | undefined;

beforeEach(() => {
  child = new FakeChild();
  spawned = [];
  realRequire = host.require;
  host.require = (m: string) => {
    if (m !== "child_process") return realRequire?.(m);
    return {
      spawn: (command: string, args: string[], options: { stdio: string[] }) => {
        spawned.push({ command, args, options });
        return child;
      },
    };
  };
});

afterEach(() => {
  host.require = realRequire;
});

/** Feed a stdout chunk exactly as the child process would. */
function emit(text: string): void {
  child.stdout.emit("data", Buffer.from(text));
}

describe("createStdioMcpTransport", () => {
  it("spawns the configured command with piped stdio", async () => {
    await createStdioMcpTransport("node", ["server.js", "--flag"]);
    expect(spawned).toEqual([{ command: "node", args: ["server.js", "--flag"], options: { stdio: ["pipe", "pipe", "pipe"] } }]);
  });

  it("writes newline-delimited JSON to stdin", async () => {
    const transport = await createStdioMcpTransport("node", []);
    void transport.send({ jsonrpc: "2.0", id: 1, method: "ping" });
    expect(child.stdin.writes).toEqual(['{"jsonrpc":"2.0","id":1,"method":"ping"}\n']);
  });

  it("resolves a request with the response carrying its id", async () => {
    const transport = await createStdioMcpTransport("node", []);
    const pending = transport.send({ jsonrpc: "2.0", id: 7, method: "tools/list" });
    emit('{"jsonrpc":"2.0","id":7,"result":{"tools":[]}}\n');
    await expect(pending).resolves.toEqual({ jsonrpc: "2.0", id: 7, result: { tools: [] } });
  });

  it("matches responses to requests when the server answers out of order", async () => {
    const transport = await createStdioMcpTransport("node", []);
    const first = transport.send({ jsonrpc: "2.0", id: 1, method: "a" });
    const second = transport.send({ jsonrpc: "2.0", id: 2, method: "b" });
    emit('{"jsonrpc":"2.0","id":2,"result":"second"}\n{"jsonrpc":"2.0","id":1,"result":"first"}\n');
    await expect(first).resolves.toMatchObject({ result: "first" });
    await expect(second).resolves.toMatchObject({ result: "second" });
  });

  it("resolves a notification to null without waiting for a reply", async () => {
    const transport = await createStdioMcpTransport("node", []);
    await expect(transport.send({ jsonrpc: "2.0", method: "notifications/initialized" })).resolves.toBeNull();
    expect(child.stdin.writes).toHaveLength(1);
  });

  it("reassembles a response split across chunks", async () => {
    const transport = await createStdioMcpTransport("node", []);
    const pending = transport.send({ jsonrpc: "2.0", id: 3, method: "x" });
    emit('{"jsonrpc":"2.0",');
    emit('"id":3,"result":"ok"}');
    emit("\n");
    await expect(pending).resolves.toMatchObject({ result: "ok" });
  });

  it("ignores server logging that is not a protocol message", async () => {
    const transport = await createStdioMcpTransport("node", []);
    const pending = transport.send({ jsonrpc: "2.0", id: 4, method: "x" });
    emit("listening on stdio\n\n");
    emit('{"jsonrpc":"2.0","id":4,"result":"ok"}\n');
    await expect(pending).resolves.toMatchObject({ result: "ok" });
  });

  it("ignores a server notification that carries no id", async () => {
    const transport = await createStdioMcpTransport("node", []);
    const pending = transport.send({ jsonrpc: "2.0", id: 5, method: "x" });
    emit('{"jsonrpc":"2.0","method":"notifications/progress"}\n');
    emit('{"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"parse"}}\n');
    emit('{"jsonrpc":"2.0","id":5,"result":"ok"}\n');
    await expect(pending).resolves.toMatchObject({ result: "ok" });
  });

  it("rejects everything in flight when the process fails to start", async () => {
    const transport = await createStdioMcpTransport("node", []);
    const pending = transport.send({ jsonrpc: "2.0", id: 1, method: "x" });
    child.emit("error", new Error("ENOENT"));
    await expect(pending).rejects.toThrow("MCP server process failed: ENOENT");
  });

  it("rejects in-flight requests on exit and reports the exit code", async () => {
    const transport = await createStdioMcpTransport("node", []);
    const pending = transport.send({ jsonrpc: "2.0", id: 1, method: "x" });
    child.emit("exit", 3);
    await expect(pending).rejects.toThrow("MCP server exited (code 3).");
  });

  it("includes the tail of stderr in the exit failure", async () => {
    const transport = await createStdioMcpTransport("node", []);
    const pending = transport.send({ jsonrpc: "2.0", id: 1, method: "x" });
    child.stderr.emit("data", Buffer.from("  config file not found  "));
    child.emit("exit", 1);
    await expect(pending).rejects.toThrow("config file not found");
  });

  it("caps the stderr tail so a noisy server cannot grow the error unbounded", async () => {
    const transport = await createStdioMcpTransport("node", []);
    const pending = transport.send({ jsonrpc: "2.0", id: 1, method: "x" });
    child.stderr.emit("data", Buffer.from("x".repeat(900)));
    child.emit("exit", 1);
    await expect(pending).rejects.toThrow(/x{500}(?!x)/);
  });

  it("stays quiet on exit when nothing is in flight", async () => {
    await createStdioMcpTransport("node", []);
    expect(() => child.emit("exit", 0)).not.toThrow();
  });

  it("rejects and forgets a request whose write fails", async () => {
    const transport = await createStdioMcpTransport("node", []);
    child.stdin.failWith = new Error("EPIPE");
    const pending = transport.send({ jsonrpc: "2.0", id: 1, method: "x" });
    await expect(pending).rejects.toThrow("EPIPE");
    expect(() => child.emit("exit", 1)).not.toThrow();
  });

  it("kills the child on close", async () => {
    const transport = await createStdioMcpTransport("node", []);
    await transport.close();
    expect(child.killed).toBe(true);
  });

  it("rejects in-flight requests when the transport is closed", async () => {
    const transport = await createStdioMcpTransport("node", []);
    const pending = transport.send({ jsonrpc: "2.0", id: 1, method: "x" });
    await transport.close();
    await expect(pending).rejects.toThrow(/closed/);
  });

  it("rejects a request the server never answers instead of hanging forever", async () => {
    vi.useFakeTimers();
    try {
      const transport = await createStdioMcpTransport("node", []);
      const pending = transport.send({ jsonrpc: "2.0", id: 1, method: "tools/call" });
      const assertion = expect(pending).rejects.toThrow(/did not reply.*within 60s/);
      await vi.advanceTimersByTimeAsync(60_000);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails pending requests cleanly when child.stdin emits EPIPE instead of crashing", async () => {
    const transport = await createStdioMcpTransport("node", []);
    const pending = transport.send({ jsonrpc: "2.0", id: 1, method: "ping" });
    const epipe = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
    expect(() => child.stdin.emit("error", epipe)).not.toThrow();
    await expect(pending).rejects.toThrow(/EPIPE/);
    // Subsequent stdin error with no pending requests must also not throw unhandled.
    expect(() => child.stdin.emit("error", epipe)).not.toThrow();
  });

  it("fails pending requests and kills child when stdout exceeds 5 MB without a newline", async () => {
    const transport = await createStdioMcpTransport("node", []);
    const pending = transport.send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const oneMb = Buffer.alloc(1024 * 1024, "a");
    for (let i = 0; i < 5; i++) {
      child.stdout.emit("data", oneMb);
    }
    expect(child.killed).toBe(false);
    // Crossing 5 MB without a newline triggers overflow and child termination.
    child.stdout.emit("data", Buffer.from("x"));
    await expect(pending).rejects.toThrow(/byte|buffer|limit/i);
    expect(child.killed).toBe(true);
  });

  it("enforces the 5 MB stdout cap by UTF-8 byte length rather than character count", async () => {
    const transport = await createStdioMcpTransport("node", []);
    const pending = transport.send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    // Each euro sign is 1 UTF-16 code unit but 3 UTF-8 bytes: 1,800,000 chars = 5,400,000 bytes > 5 MB.
    const multiByte = Buffer.from("€".repeat(1_800_000), "utf8");
    expect(multiByte.length).toBeGreaterThan(5 * 1024 * 1024);
    child.stdout.emit("data", multiByte);
    await expect(pending).rejects.toThrow(/byte|buffer|limit/i);
    expect(child.killed).toBe(true);
  });

  it("resets the stdout byte count across newline-delimited frames", async () => {
    const transport = await createStdioMcpTransport("node", []);
    const pending = transport.send({ jsonrpc: "2.0", id: 9, method: "ping" });
    const oneMbLine = Buffer.from("a".repeat(1024 * 1024) + "\n");
    for (let i = 0; i < 6; i++) {
      child.stdout.emit("data", oneMbLine);
    }
    expect(child.killed).toBe(false);
    emit('{"jsonrpc":"2.0","id":9,"result":"ok"}\n');
    await expect(pending).resolves.toEqual({ jsonrpc: "2.0", id: 9, result: "ok" });
  });

  it("decodes adjacent responses when a chunk crosses the frame limit and splits a character", async () => {
    const transport = await createStdioMcpTransport("node", []);
    const responses = Promise.all([
      transport.send({ jsonrpc: "2.0", id: 1, method: "first" }),
      transport.send({ jsonrpc: "2.0", id: 2, method: "second" }),
    ]);
    const prefix = '{"jsonrpc":"2.0","id":1,"result":"';
    const suffix = '"}';
    const first = "a".repeat(5 * 1024 * 1024 - prefix.length - suffix.length);
    const euro = Buffer.from("€");
    emit(prefix + first);
    child.stdout.emit("data", Buffer.concat([
      Buffer.from(suffix + '\n{"jsonrpc":"2.0","id":2,"result":"'),
      euro.subarray(0, 1),
    ]));
    child.stdout.emit("data", Buffer.concat([euro.subarray(1), Buffer.from('"}\n')]));

    const [firstReply, secondReply] = await responses;
    expect(firstReply?.result).toBe(first);
    expect(secondReply?.result).toBe("€");
    expect(child.killed).toBe(false);
  });

  it("rejects notification send() when stdin.write fails", async () => {
    const transport = await createStdioMcpTransport("node", []);
    child.stdin.failWith = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
    await expect(
      transport.send({ jsonrpc: "2.0", method: "notifications/initialized" }),
    ).rejects.toThrow(/EPIPE/);
  });

  it("waits for the stdin.write callback before settling notification send()", async () => {
    const transport = await createStdioMcpTransport("node", []);
    child.stdin.deferWrites = true;
    let settled = false;
    const sending = transport
      .send({ jsonrpc: "2.0", method: "notifications/initialized" })
      .then((res) => {
        settled = true;
        return res;
      });
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(child.stdin.pendingCallbacks).toHaveLength(1);
    child.stdin.pendingCallbacks.shift()!(null);
    await expect(sending).resolves.toBeNull();
    expect(settled).toBe(true);
  });

  it("guards close() when child.kill throws or close() is called repeatedly", async () => {
    const transport = await createStdioMcpTransport("node", []);
    const pending = transport.send({ jsonrpc: "2.0", id: 1, method: "ping" });
    child.killError = Object.assign(new Error("ESRCH"), { code: "ESRCH" });
    await expect(transport.close()).resolves.toBeUndefined();
    await expect(pending).rejects.toThrow(/closed/);

    const transport2 = await createStdioMcpTransport("node", []);
    child.killError = null;
    child.killed = false;
    child.killCalls = 0;
    await transport2.close();
    await transport2.close();
    expect(child.killCalls).toBe(1);
  });
});
