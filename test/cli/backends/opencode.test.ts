import { describe, it, expect, vi } from "vitest";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { opencodeBackend, buildOpencodeArgv, opencodeEnv, parseOpencodeLine } from "../../../src/cli/backends/opencode";
import { mcpConfigJson } from "../../../src/cli/argv";
import { runCliCompletion } from "../../../src/cli/completion";
import { CliSession, type CliChild } from "../../../src/cli/session";

const input = {
  model: "provider-a/model-a",
  systemPromptFile: "",
  mcpConfigJson: mcpConfigJson(51234, "tok"),
  allowedTools: [],
  maxTurns: 10,
  cwd: "/v",
};

function fixtureText(name: string): string {
  return readFileSync(join(__dirname, "../../fixtures/cli", name), "utf8");
}

function fixture(name: string): string[] {
  return fixtureText(name).trim().split("\n");
}

class Child extends EventEmitter {
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  written = "";
  stdin = { write: (chunk: string, cb?: (err?: Error | null) => void) => { this.written += chunk; cb?.(); }, end: () => undefined };
  kill(): boolean { return true; }
  play(output: string, code: number): void {
    this.stdout.emit("data", Buffer.from(output));
    this.emit("exit", code);
    this.emit("close", code);
  }
}

describe("buildOpencodeArgv", () => {
  it("runs a private server and leaves the directory to the process and the prompt to stdin", () => {
    expect(buildOpencodeArgv({ ...input, message: "--help me" })).toEqual(["run", "--format", "json", "--standalone", "--model", "provider-a/model-a"]);
    expect(opencodeBackend.stdinPrompt?.({ ...input, message: "--help me", systemPromptText: "sys" })).toBe("sys\n\n--help me");
  });

  it("passes --model only when a model is set, and --session to continue one", () => {
    expect(buildOpencodeArgv({ ...input, model: "" })).not.toContain("--model");
    expect(buildOpencodeArgv({ ...input, resumeSessionId: "ses_1" }).slice(-2)).toEqual(["--session", "ses_1"]);
  });
});

describe("opencodeEnv", () => {
  it("adds the vault server with direct tools, allows its tools, and denies plugins that are not built in", () => {
    expect(JSON.parse(opencodeEnv(input).OPENCODE_CONFIG_CONTENT!)).toEqual({
      policies: [{ action: "plugin.use", resource: "*", effect: "deny" }],
      mcp: { servers: { "obsidian-vault": { type: "remote", url: "http://127.0.0.1:51234/mcp", headers: { Authorization: "Bearer tok" }, oauth: false, codemode: false } } },
      permissions: [{ action: "obsidian-vault_*", resource: "*", effect: "allow" }],
    });
  });
});

describe("parseOpencodeLine", () => {
  it("reads the session id from the first step and leaves the end of the turn to the process", () => {
    expect(fixture("opencode-basic.jsonl").flatMap(parseOpencodeLine)).toEqual([
      { kind: "init", sessionId: "ses_fixture", model: "", tools: [], mcp: [] },
      { kind: "text", delta: "ok" },
    ]);
  });

  it("pairs each tool call with its output or error and names vault tools as the bridge does", () => {
    const events = fixture("opencode-tool.jsonl").flatMap(parseOpencodeLine).filter((e) => e.kind === "toolUse" || e.kind === "toolResult");
    expect(events).toEqual([
      { kind: "toolUse", block: { type: "tool_use", id: "call_1", name: "glob", input: { pattern: "*" } } },
      { kind: "toolResult", id: "call_1", content: "note.txt", isError: false },
      { kind: "toolUse", block: { type: "tool_use", id: "call_2", name: "mcp__obsidian-vault__note_read", input: { path: "Missing.md" } } },
      { kind: "toolResult", id: "call_2", content: "Note not found: Missing.md", isError: true },
    ]);
  });

  it("reports a reply cut at the output limit and ignores lines that are not JSON", () => {
    const cut = fixture("opencode-basic.jsonl").at(-1)!.replace('"reason":"stop"', '"reason":"length"');
    expect(parseOpencodeLine(cut)).toEqual([expect.objectContaining({ kind: "result", subtype: "length", isError: true })]);
    expect(parseOpencodeLine("not json")).toEqual([]);
  });
});

describe("an OpenCode chat turn", () => {
  const start = () => {
    const child = new Child();
    const notices: string[] = [];
    const session = new CliSession({ backend: opencodeBackend, spawnTurn: () => child as unknown as CliChild, argvTemplate: input });
    const turn = session.run({ model: "", system: "", maxTokens: 1, messages: [{ role: "user", content: "hello" }] }, { onText: () => undefined, onNotice: (n) => notices.push(n) });
    return { child, notices, session, turn };
  };

  it("settles when the process ends, with the text, the trace and the session to continue", async () => {
    const { child, session, turn } = start();
    child.play(fixtureText("opencode-tool.jsonl"), 0);
    const result = await turn;
    expect(child.written).toBe("hello");
    expect(result.error).toBeUndefined();
    expect(result.text).toContain("note.txt");
    expect(result.trace.map((t) => t.name)).toEqual(["glob", "mcp__obsidian-vault__note_read"]);
    expect(session.sessionId()).toBe("ses_fixture");
  });

  it("reports an error that follows a finished step", async () => {
    const { child, notices, turn } = start();
    child.play(fixtureText("opencode-error.jsonl"), 1);
    const result = await turn;
    expect(result.error?.message).toBe("Invalid API key");
    expect(result.text).toBe("partial");
    expect(notices.join()).toContain("Rate limited");
  });
});

describe("opencodeBackend.probe", () => {
  it("counts the connections of every integration", async () => {
    const run = vi.fn(async () => ({ stdout: fixtureText("opencode-auth.json"), code: 0 }));
    expect(await opencodeBackend.probe(run)).toEqual({ loggedIn: true, method: "3 credentials" });
    expect(run).toHaveBeenLastCalledWith(["auth", "list", "--format", "json", "--standalone"]);
  });

  it("reports signed out with no connections, a failed command or unreadable output", async () => {
    for (const result of [{ stdout: "[]\n", code: 0 }, { stdout: "", code: 1 }, { stdout: "No authenticated integrations\n", code: 0 }]) {
      expect(await opencodeBackend.probe(async () => result)).toEqual({ loggedIn: false, method: "" });
    }
  });
});

describe("opencodeBackend metadata", () => {
  it("has no permission-prompt tool, so writes must gate in bridgeTools", () => {
    expect(opencodeBackend.supportsPermissionPrompt).toBe(false);
    expect(opencodeBackend.supportsMcp).toBe(true);
    expect(opencodeBackend.binary).toBe("opencode");
  });
});

describe("an OpenCode completion", () => {
  it("includes text and structured errors received after exit", async () => {
    const start = (child: Child) => runCliCompletion(
      { backend: opencodeBackend, spawn: () => child as unknown as CliChild },
      { model: "p/m", system: "sys", maxTokens: 1, messages: [{ role: "user", content: "hi" }] },
      "/v",
    );
    const success = new Child();
    const reply = start(success);
    success.stdout.emit("data", Buffer.from('{"type":"text","part":{"text":"first"}}\n'));
    success.emit("exit", 0);
    success.stdout.emit("data", Buffer.from('{"type":"text","part":{"text":" last"}}'));
    success.emit("close", 0);

    const failed = new Child();
    const error = expect(start(failed)).rejects.toThrow("provider failed");
    failed.emit("exit", 1);
    failed.stdout.emit("data", Buffer.from('{"type":"error","error":{"message":"provider failed"}}\n'));
    failed.emit("close", 1);
    await Promise.all([expect(reply).resolves.toBe("first last"), error]);
  });

  it("runs an archived session without the vault server and sends the prompt on stdin", async () => {
    const child = new Child();
    const calls: { argv: string[]; env?: Record<string, string> }[] = [];
    const reply = runCliCompletion(
      { backend: opencodeBackend, spawn: (argv, env) => { calls.push({ argv, ...(env ? { env } : {}) }); return child as unknown as CliChild; } },
      { model: "p/m", system: "sys", maxTokens: 1, messages: [{ role: "user", content: "hi" }] },
      "/v",
    );
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    child.play(fixtureText("opencode-basic.jsonl"), 0);
    expect(await reply).toBe("ok");
    expect(calls[0]!.argv).toEqual(["run", "--format", "json", "--standalone", "--model", "p/m", "--archived", "--title", "Companion utility request"]);
    expect(JSON.parse(calls[0]!.env!.OPENCODE_CONFIG_CONTENT!)).toEqual({ policies: [{ action: "plugin.use", resource: "*", effect: "deny" }] });
    expect(child.written).toBe("sys\n\nhi");
  });
});
