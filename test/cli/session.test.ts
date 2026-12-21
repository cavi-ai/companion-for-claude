import { EventEmitter } from "node:events";
import { describe, it, expect, vi } from "vitest";
import { CliSession, userMessageLine, plainUserMessageText } from "../../src/cli/session";
import { claudeBackend } from "../../src/cli/backends/claude";
import { codexBackend } from "../../src/cli/backends/codex";
import { mcpConfigJson } from "../../src/cli/argv";
import type { CompletionRequest } from "../../src/providers/types";
import type { CliArgvInput } from "../../src/cli/backends/types";

class FakeStdin extends EventEmitter {
  writes: string[] = [];
  ended = false;
  write(chunk: string, cb?: (err?: Error | null) => void): boolean { this.writes.push(chunk); cb?.(null); return true; }
  end(): void { this.ended = true; }
}
class FakeChild extends EventEmitter {
  stdin = new FakeStdin();
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  signals: string[] = [];
  kill(signal?: string): boolean { this.signals.push(signal ?? "SIGTERM"); return true; }
}

const req: CompletionRequest = { system: "sys", messages: [{ role: "user", content: "hello" }], model: "m", maxTokens: 10 };
const init = '{"type":"system","subtype":"init","session_id":"s1","model":"m","tools":[],"mcp_servers":[{"name":"obsidian-vault","status":"connected"}]}\n';
const text = (t: string) => `{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"${t}"}}}\n`;
const result = (t: string, subtype = "success") => `{"type":"result","subtype":"${subtype}","result":"${t}","session_id":"s1","is_error":false,"usage":{"input_tokens":1,"output_tokens":1}}\n`;
const errorResult = (t: string) => `{"type":"result","subtype":"success","result":"${t}","session_id":"s1","is_error":true,"api_error_status":404,"usage":{"input_tokens":0,"output_tokens":0}}\n`;

function session(transcript?: string): { s: CliSession; children: FakeChild[] } {
  const children: FakeChild[] = [];
  const s = new CliSession({ backend: claudeBackend, spawn: () => { const c = new FakeChild(); children.push(c); return c; }, ...(transcript !== undefined ? { transcript } : {}) });
  return { s, children };
}
const feed = (c: FakeChild, s: string) => c.stdout.emit("data", Buffer.from(s));

describe("userMessageLine", () => {
  it("wraps the last user message as a stream-json user line", () => {
    expect(JSON.parse(userMessageLine(req, null))).toEqual({ type: "user", message: { role: "user", content: [{ type: "text", text: "hello" }] } });
  });
  it("prepends the transcript block once when given", () => {
    const line = JSON.parse(userMessageLine(req, "Conversation so far:\nu: hi"));
    expect(line.message.content[0]).toEqual({ type: "text", text: "Conversation so far:\nu: hi" });
    expect(line.message.content[1]).toEqual({ type: "text", text: "hello" });
  });
  it("carries image and document blocks through", () => {
    const withImage: CompletionRequest = { ...req, messages: [{ role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "AA==" } }, { type: "text", text: "what is this" }] }] };
    const line = JSON.parse(userMessageLine(withImage, null));
    expect(line.message.content).toEqual([{ type: "image", source: { type: "base64", media_type: "image/png", data: "AA==" } }, { type: "text", text: "what is this" }]);
  });
});

describe("CliSession", () => {
  it("spawns on first run, writes the user line, streams text, resolves on result", async () => {
    const { s, children } = session();
    const text_: string[] = [];
    const turn = s.run(req, { onText: (d) => text_.push(d) });
    expect(children).toHaveLength(1);
    expect(children[0]!.stdin.writes).toHaveLength(1);
    feed(children[0]!, init + text("po") + text("ng") + result("pong"));
    const r = await turn;
    expect(r.text).toBe("pong");
    expect(text_.join("")).toBe("pong");
    expect(s.sessionId()).toBe("s1");
  });

  it("surfaces an is_error result as a turn error instead of an empty reply", async () => {
    const { s, children } = session();
    const text_: string[] = [];
    const turn = s.run(req, { onText: (d) => text_.push(d) });
    feed(children[0]!, init + errorResult("There's an issue with the selected model (e2e-model)."));
    const r = await turn;
    expect(r.text).toBe("");
    expect(r.error?.message).toContain("selected model (e2e-model)");
  });

  it("reuses the process for the next turn and injects the transcript only once", async () => {
    const { s, children } = session("Conversation so far:\nu: earlier");
    const first = s.run(req, { onText: () => undefined });
    feed(children[0]!, init + result("a"));
    await first;
    const second = s.run(req, { onText: () => undefined });
    feed(children[0]!, result("b"));
    await second;
    expect(children).toHaveLength(1);
    const lines = children[0]!.stdin.writes.map((w) => JSON.parse(w));
    expect(lines[0].message.content[0].text).toContain("Conversation so far");
    expect(lines[1].message.content).toHaveLength(1);
  });

  it("rejects a second run while one is streaming", async () => {
    const { s, children } = session();
    const first = s.run(req, { onText: () => undefined });
    await expect(s.run(req, { onText: () => undefined })).rejects.toThrow(/already running/);
    feed(children[0]!, init + result("x"));
    await first;
  });

  it("records tool_use and tool_result as a trace and fires the chip handlers", async () => {
    const { s, children } = session();
    const started: string[] = [];
    const finished: string[] = [];
    const turn = s.run(req, { onText: () => undefined, onToolStart: (b) => started.push(b.name), onToolResult: (b, r) => finished.push(`${b.name}:${r.is_error ? "err" : "ok"}`) });
    feed(children[0]!, init
      + '{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","id":"t1","name":"mcp__obsidian-vault__note_create","input":{"title":"S"}}]}}\n'
      + '{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":"User declined.","is_error":true}]}}\n'
      + text("DENIED") + result("DENIED"));
    const r = await turn;
    expect(started).toEqual(["mcp__obsidian-vault__note_create"]);
    expect(finished).toEqual(["mcp__obsidian-vault__note_create:err"]);
    expect(r.trace).toEqual([{ name: "mcp__obsidian-vault__note_create", argsSummary: '{"title":"S"}', resultPreview: "User declined.", ok: false }]);
    expect(r.text).toBe("DENIED");
  });

  it("fails the turn and interrupts when the bridge did not connect", async () => {
    const { s, children } = session();
    const turn = s.run(req, { onText: () => undefined });
    feed(children[0]!, '{"type":"system","subtype":"init","session_id":"s1","model":"m","tools":[],"mcp_servers":[{"name":"obsidian-vault","status":"failed"}]}\n');
    const r = await turn;
    expect(r.error?.message).toMatch(/MCP bridge not connected \(obsidian-vault: failed\)/);
    expect(children[0]!.signals).toContain("SIGINT");
  });

  it("maps error_max_turns to capped and reports usage", async () => {
    const { s, children } = session();
    const usage: number[] = [];
    const notices: string[] = [];
    const turn = s.run(req, { onText: () => undefined, onUsage: (u) => usage.push(u.output_tokens ?? 0), onNotice: (n) => notices.push(n) });
    feed(children[0]!, init + result("partial", "error_max_turns"));
    const r = await turn;
    expect(r.capped).toBe(true);
    expect(usage).toEqual([1]);
    expect(notices[0]).toMatch(/tool iteration/);
  });

  it("fails a turn when the process exits mid-stream, with the stderr tail", async () => {
    const { s, children } = session();
    const turn = s.run(req, { onText: () => undefined });
    children[0]!.emit("exit", 1);
    children[0]!.stderr.emit("data", Buffer.from("boom: not logged in"));
    children[0]!.emit("close", 1);
    const r = await turn;
    expect(r.error?.message).toMatch(/exited \(code 1\).*not logged in/);
    expect(s.isClosed()).toBe(true);
  });

  it("interrupt sends SIGINT; close ends stdin and terminates", async () => {
    const { s, children } = session();
    const turn = s.run(req, { onText: () => undefined });
    s.interrupt();
    expect(children[0]!.signals).toEqual(["SIGINT"]);
    feed(children[0]!, init + result(""));
    await turn;
    const closing = s.close();
    children[0]!.emit("exit", 0);
    await closing;
    expect(children[0]!.stdin.ended).toBe(true);
    expect(s.isClosed()).toBe(true);
    await expect(s.run(req, { onText: () => undefined })).rejects.toThrow(/closed/);
  });

  it("interrupt sends SIGINT, the aborted result still settles the turn, and the session is spent", async () => {
    const { s, children } = session();
    const turn = s.run(req, { onText: () => {} });
    feed(children[0]!, init + text("1"));
    s.interrupt();
    expect(children[0]!.signals).toEqual(["SIGINT"]);
    expect(s.isClosed()).toBe(true);
    const r = await turn;
    expect(r.text).toBe("1");
    expect(r.aborted).toBe(true);
    expect(r.error).toBeUndefined();
    feed(children[0]!, result("late"));
    children[0]!.emit("exit", 0);
    children[0]!.emit("close", 0);
    await expect(s.run(req, { onText: () => {} })).rejects.toThrow(/closed/);
    expect(children).toHaveLength(1);
  });

  it("settles immediately and escalates when a child ignores interruption", async () => {
    vi.useFakeTimers();
    try {
      const { s, children } = session();
      const turn = s.run(req, { onText: () => {} });
      feed(children[0]!, init + text("partial"));

      s.interrupt();

      await expect(turn).resolves.toMatchObject({ text: "partial", aborted: true });
      expect(children[0]!.signals).toEqual(["SIGINT"]);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(children[0]!.signals).toEqual(["SIGINT", "SIGTERM", "SIGKILL"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a process exit closes the session so the next turn gets a fresh one from the registry", async () => {
    const { s, children } = session();
    const turn = s.run(req, { onText: () => {} });
    feed(children[0]!, init + text("par"));
    children[0]!.emit("close", 0);
    const r = await turn;
    expect(r.error?.message).toContain("exited (code 0)");
    expect(s.isClosed()).toBe(true);
  });
});

describe("CliSession idle watchdog", () => {
  it("notices once after 60s of silence", async () => {
    vi.useFakeTimers();
    try {
      const { s, children } = session();
      const notices: string[] = [];
      const turn = s.run(req, { onText: () => {}, onNotice: (n) => notices.push(n) });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(notices).toEqual(["Claude Code has been silent for 60s — still waiting. Stop to cancel."]);
      feed(children[0]!, init + result("done"));
      await turn;
    } finally {
      vi.useRealTimers();
    }
  });

  it("resets on stdout bytes, including a line the parser does not recognize", async () => {
    vi.useFakeTimers();
    try {
      const { s, children } = session();
      const notices: string[] = [];
      const turn = s.run(req, { onText: () => {}, onNotice: (n) => notices.push(n) });
      await vi.advanceTimersByTimeAsync(50_000);
      feed(children[0]!, '{"type":"nonsense_event_kind"}\n');
      await vi.advanceTimersByTimeAsync(50_000); // 100s since start, only 50s since the reset
      expect(notices).toEqual([]);
      await vi.advanceTimersByTimeAsync(10_000); // 60s since the reset
      expect(notices).toEqual(["Claude Code has been silent for 60s — still waiting. Stop to cancel."]);
      feed(children[0]!, init + result("done"));
      await turn;
    } finally {
      vi.useRealTimers();
    }
  });

  it("resets on stderr bytes", async () => {
    vi.useFakeTimers();
    try {
      const { s, children } = session();
      const notices: string[] = [];
      const turn = s.run(req, { onText: () => {}, onNotice: (n) => notices.push(n) });
      await vi.advanceTimersByTimeAsync(50_000);
      children[0]!.stderr.emit("data", Buffer.from("some diagnostic\n"));
      await vi.advanceTimersByTimeAsync(50_000);
      expect(notices).toEqual([]);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(notices).toEqual(["Claude Code has been silent for 60s — still waiting. Stop to cancel."]);
      feed(children[0]!, init + result("done"));
      await turn;
    } finally {
      vi.useRealTimers();
    }
  });

  it("pauses while a tool is pending, then re-arms once it resolves", async () => {
    vi.useFakeTimers();
    try {
      const { s, children } = session();
      const notices: string[] = [];
      const turn = s.run(req, { onText: () => {}, onNotice: (n) => notices.push(n) });
      feed(children[0]!, init
        + '{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","id":"t1","name":"vault_search","input":{}}]}}\n');
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(notices).toEqual([]);
      expect(s.isBusy()).toBe(true);
      feed(children[0]!, '{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":"ok","is_error":false}]}}\n');
      await vi.advanceTimersByTimeAsync(60_000);
      expect(notices).toEqual(["Claude Code has been silent for 60s — still waiting. Stop to cancel."]);
      feed(children[0]!, result("done"));
      await turn;
    } finally {
      vi.useRealTimers();
    }
  });

  it("aborts after 5 minutes of silence, interrupting the child and closing the session", async () => {
    vi.useFakeTimers();
    try {
      const { s, children } = session();
      const turn = s.run(req, { onText: () => {} });
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      const r = await turn;
      expect(r.error?.message).toMatch(/no output for 5 minutes/);
      expect(children[0]!.signals).toContain("SIGINT");
      expect(s.isClosed()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears the watchdog after a normal result, leaving no pending timers", async () => {
    vi.useFakeTimers();
    try {
      const { s, children } = session();
      const turn = s.run(req, { onText: () => {} });
      feed(children[0]!, init + result("pong"));
      await turn;
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("plainUserMessageText", () => {
  it("returns the last user message as plain text", () => {
    expect(plainUserMessageText(req)).toBe("hello");
  });
  it("joins only text blocks, dropping image/document blocks", () => {
    const withImage: CompletionRequest = { ...req, messages: [{ role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "AA==" } }, { type: "text", text: "what is this" }] }] };
    expect(plainUserMessageText(withImage)).toBe("what is this");
  });
});

describe("CliSession per-turn (codex, opencode)", () => {
  const argvTemplate: Omit<CliArgvInput, "message" | "systemPromptText" | "resumeSessionId" | "sessionId"> = {
    model: "gpt-5.1-codex",
    systemPromptFile: "",
    mcpConfigJson: mcpConfigJson(51234, "tok"),
    allowedTools: [],
    maxTurns: 10,
    cwd: "/tmp/vault",
  };

  function perTurnSession(overrides: Partial<{ initialSessionId: string; systemPromptText: string; transcript: string }> = {}) {
    const children: FakeChild[] = [];
    const calls: { argv: string[]; env: Record<string, string> | undefined }[] = [];
    const s = new CliSession({
      backend: codexBackend,
      spawnTurn: (argv, env) => { calls.push({ argv, env }); const c = new FakeChild(); children.push(c); return c; },
      argvTemplate,
      systemPromptText: "SYSTEM PROMPT",
      ...overrides,
    });
    return { s, children, calls };
  }

  it("spawns a fresh child per run(), passes '-' in argv, and writes the system-prompt-prefixed message to stdin", async () => {
    const { s, children, calls } = perTurnSession();
    const turn = s.run(req, { onText: () => undefined });
    expect(children).toHaveLength(1);
    expect(calls[0]!.argv[calls[0]!.argv.length - 1]).toBe("-");
    expect(children[0]!.stdin.writes).toEqual(["SYSTEM PROMPT\n\nhello"]);
    expect(children[0]!.stdin.ended).toBe(true);
    feed(children[0]!, '{"type":"thread.started","thread_id":"th1"}\n{"type":"item.completed","item":{"type":"agent_message","text":"hi"}}\n{"type":"turn.completed","usage":{}}\n');
    const r = await turn;
    expect(r.text).toBe("hi");
    expect(s.sessionId()).toBe("th1");
  });

  it("threads the resume id into the second turn's argv and writes only the message to stdin", async () => {
    const { s, children, calls } = perTurnSession();
    const first = s.run(req, { onText: () => undefined });
    feed(children[0]!, '{"type":"thread.started","thread_id":"th1"}\n{"type":"turn.completed","usage":{}}\n');
    await first;
    const second = s.run(req, { onText: () => undefined });
    expect(children).toHaveLength(2);
    const argv2 = calls[1]!.argv;
    expect(argv2[argv2.indexOf("resume") + 1]).toBe("th1");
    expect(argv2[argv2.length - 1]).toBe("-");
    expect(children[1]!.stdin.writes).toEqual(["hello"]);
    expect(children[1]!.stdin.ended).toBe(true);
    feed(children[1]!, '{"type":"turn.completed","usage":{}}\n');
    await second;
  });

  it("settles with the buffered text when the child exits cleanly without a result event", async () => {
    const { s, children } = perTurnSession();
    const turn = s.run(req, { onText: () => undefined });
    feed(children[0]!, '{"type":"thread.started","thread_id":"th1"}\n{"type":"item.completed","item":{"type":"agent_message","text":"partial"}}\n');
    children[0]!.emit("exit", 0);
    children[0]!.emit("close", 0);
    const r = await turn;
    expect(r.text).toBe("partial");
    expect(r.error).toBeUndefined();
    expect(s.isClosed()).toBe(false);
  });

  it("settles as an error when the child exits nonzero without a result event", async () => {
    const { s, children } = perTurnSession();
    const turn = s.run(req, { onText: () => undefined });
    children[0]!.stderr.emit("data", Buffer.from("boom"));
    children[0]!.emit("exit", 1);
    children[0]!.emit("close", 1);
    const r = await turn;
    expect(r.error?.message).toMatch(/exited \(code 1\).*boom/);
    expect(s.isClosed()).toBe(false);
  });

  it("aborts by killing the child and settling as interrupted, without closing the session", async () => {
    const { s, children } = perTurnSession();
    const turn = s.run(req, { onText: () => undefined });
    feed(children[0]!, '{"type":"thread.started","thread_id":"th1"}\n{"type":"item.completed","item":{"type":"agent_message","text":"partial"}}\n');
    s.interrupt();
    expect(children[0]!.signals).toEqual(["SIGINT"]);
    const r = await turn;
    expect(r.aborted).toBe(true);
    expect(r.text).toBe("partial");
    expect(s.isClosed()).toBe(false);
  });

  it("flushes late NDJSON on close, ignores stale children, and deduplicates tool IDs", async () => {
    const { s, children } = perTurnSession();
    const started: string[] = [];
    const finished: string[] = [];
    const firstTurn = s.run(req, {
      onText: () => undefined,
      onToolStart: (b) => started.push(`${b.id}:${b.name}`),
      onToolResult: (b) => finished.push(`${b.id}:${b.name}`),
    });
    const child1 = children[0]!;
    feed(
      child1,
      '{"type":"thread.started","thread_id":"th1"}\n' +
        '{"type":"item.started","item":{"id":"dup_1","type":"command_execution","command":"ls"}}\n' +
        '{"type":"item.started","item":{"id":"dup_1","type":"command_execution","command":"ls -la"}}\n' +
        '{"type":"item.completed","item":{"id":"dup_1","type":"command_execution","aggregated_output":"ok","exit_code":0}}\n',
    );
    // The final line arrives after exit without a newline.
    child1.emit("exit", 0);
    feed(child1, '{"type":"item.completed","item":{"type":"agent_message","text":"flushed-on-close"}}');
    child1.emit("close", 0);
    const res1 = await firstTurn;
    expect(res1.text).toBe("flushed-on-close");
    expect(started).toEqual(["dup_1:shell"]);
    expect(finished).toEqual(["dup_1:shell"]);

    // Second turn: stale exit from child1 must not abort or corrupt child2
    const secondTurn = s.run(req, { onText: () => undefined });
    const child2 = children[1]!;
    child1.stderr.emit("data", Buffer.from("stale stderr"));
    child1.emit("exit", 1);
    child1.emit("close", 1);
    feed(child2, '{"type":"item.completed","item":{"type":"agent_message","text":"turn2-ok"}}\n');
    child2.emit("exit", 0);
    child2.emit("close", 0);
    const res2 = await secondTurn;
    expect(res2.text).toBe("turn2-ok");
    expect(res2.error).toBeUndefined();
  });

  it("resumes immediately when constructed with an initialSessionId, without prepending the system prompt", async () => {
    const { s, children, calls } = perTurnSession({ initialSessionId: "th-existing" });
    const turn = s.run(req, { onText: () => undefined });
    const argv = calls[0]!.argv;
    expect(argv[argv.indexOf("resume") + 1]).toBe("th-existing");
    expect(argv[argv.length - 1]).toBe("-");
    expect(children[0]!.stdin.writes).toEqual(["hello"]);
    expect(children[0]!.stdin.ended).toBe(true);
    feed(children[0]!, '{"type":"turn.completed","usage":{}}\n');
    await turn;
  });

  it("settles with an error when writing the per-turn prompt to stdin fails", async () => {
    const child = new FakeChild();
    child.stdin.write = (_chunk: string, cb?: (err?: Error | null) => void) => {
      cb?.(new Error("EPIPE"));
      return false;
    };
    const s = new CliSession({
      backend: codexBackend,
      spawnTurn: () => child,
      argvTemplate,
      systemPromptText: "SYSTEM PROMPT",
    });
    const r = await s.run(req, { onText: () => undefined });
    expect(r.error?.message).toMatch(/Could not write to Codex: EPIPE/);
    expect(() => child.stdin.emit("error", new Error("EPIPE"))).not.toThrow();
  });

  it("interrupt during drain settles the turn as aborted without waiting for close", async () => {
    const { s, children } = perTurnSession();
    const turn = s.run(req, { onText: () => undefined });
    feed(children[0]!, '{"type":"thread.started","thread_id":"th1"}\n{"type":"item.completed","item":{"type":"agent_message","text":"partial"}}\n');
    children[0]!.emit("exit", 0);
    // draining now — interrupt must resolve the turn immediately
    s.interrupt();
    const r = await turn;
    expect(r.aborted).toBe(true);
    expect(r.text).toBe("partial");
    // late close after drain was cancelled — must not throw or re-settle
    children[0]!.emit("close", 0);
  });
});
