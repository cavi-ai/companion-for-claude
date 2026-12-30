import { afterEach, describe, expect, it, vi } from "vitest";
import { acpBackendFor } from "../../../src/cli/backends/acp";
import type { AgentAction, CliProtocolOptions } from "../../../src/cli/backends/types";
import { runCliCompletion } from "../../../src/cli/completion";
import { CliSession } from "../../../src/cli/session";
import { StreamJsonParser, type CliEvent } from "../../../src/cli/streamJson";
import type { CompletionRequest } from "../../../src/providers/types";
import { answering, initialized, messageChunk, ScriptedAcpAgent } from "../../fakes/acpAgent";

const backend = acpBackendFor(() => "scripted-agent --acp");
const protocol = backend.protocol!;
const req: CompletionRequest = { system: "sys", messages: [{ role: "user", content: "hello" }], model: "", maxTokens: 10 };
const userLine = (text: string): string => `${JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text }] } })}\n`;
const options = (over: Partial<CliProtocolOptions> = {}): CliProtocolOptions => ({ cwd: "/vault", model: "", systemPrompt: "Be brief.", ...over });

function connect(agent: ScriptedAcpAgent, over: Partial<CliProtocolOptions> = {}) {
  const events: CliEvent[] = [];
  const parser = new StreamJsonParser((line) => backend.parseLine(line));
  const child = protocol.connect(agent, options(over));
  child.stdout.on("data", (chunk) => events.push(...parser.push(String(chunk))));
  return { child, events, done: () => vi.waitFor(() => expect(events.some((event) => event.kind === "result")).toBe(true)) };
}

function session(agent: ScriptedAcpAgent, over: Partial<CliProtocolOptions> = {}): CliSession {
  return new CliSession({ backend, spawn: () => protocol.connect(agent, options(over)) });
}

/** An agent that asks for permission once, then ends the turn. */
function asking(toolCall: Record<string, unknown>, optionKinds: string[]): ScriptedAcpAgent {
  const agent: ScriptedAcpAgent = new ScriptedAcpAgent({
    ...answering(),
    "session/prompt": async () => {
      agent.send({ id: "ask", method: "session/request_permission", params: { sessionId: "sess-1", toolCall, options: optionKinds.map((kind) => ({ optionId: `id-${kind}`, name: kind, kind })) } });
      await vi.waitFor(() => expect(agent.answer("ask")).toBeDefined());
      return { result: { stopReason: "end_turn" } };
    },
  });
  return agent;
}

afterEach(() => { vi.useRealTimers(); });

describe("ACP turn", () => {
  it("ignores incomplete session notifications and continues the turn", async () => {
    const agent = new ScriptedAcpAgent({
      ...answering(),
      "session/prompt": (_params, self) => {
        self.send({ method: "session/update" });
        self.send({ method: "session/update", params: { sessionId: "sess-1" } });
        self.update({ sessionUpdate: "agent_message_chunk" });
        self.update(messageChunk("Still here"));
        return { result: { stopReason: "end_turn" } };
      },
    });
    expect((await session(agent).run(req, { onText: () => undefined })).text).toBe("Still here");
  });

  it("turns two message chunks and the end of the turn into two text events and one done event", async () => {
    const agent = new ScriptedAcpAgent(answering("Hello ", "vault"));
    const { child, events, done } = connect(agent);
    child.stdin.write(userLine("hi"));
    await done();
    expect(events.filter((event) => event.kind === "text")).toEqual([{ kind: "text", delta: "Hello " }, { kind: "text", delta: "vault" }]);
    expect(events.filter((event) => event.kind === "result")).toEqual([expect.objectContaining({ subtype: "success", isError: false })]);
  });

  it("negotiates version 1, advertises no file-system or terminal access, and opens the session in the vault", async () => {
    const agent = new ScriptedAcpAgent({ ...answering("ok"), initialize: () => initialized({ mcpCapabilities: { http: true } }) });
    const { child, done } = connect(agent, { mcp: { url: "http://127.0.0.1:9/mcp", token: "tok" } });
    child.stdin.write(userLine("hi"));
    await done();
    const init = agent.sent("initialize")[0]!.params;
    expect(init.protocolVersion).toBe(1);
    expect(init.clientCapabilities.fs).toBeUndefined();
    expect(init.clientCapabilities.terminal).toBeUndefined();
    expect(agent.sent("session/new")[0]!.params).toEqual({
      cwd: "/vault",
      mcpServers: [{ type: "http", name: "obsidian-vault", url: "http://127.0.0.1:9/mcp", headers: [{ name: "Authorization", value: "Bearer tok" }] }],
    });
  });

  it("says the vault tools are off when the agent cannot connect to them", async () => {
    const agent = new ScriptedAcpAgent(answering("ok"));
    const notices: string[] = [];
    await session(agent, { mcp: { url: "http://127.0.0.1:9/mcp", token: "tok" } }).run(req, { onText: () => undefined, onNotice: (text) => notices.push(text) });
    expect(agent.sent("session/new")[0]!.params.mcpServers).toEqual([]);
    expect(notices.join()).toContain("vault tools are off");
  });

  it("refuses an agent that answers with another protocol version and ends its process", async () => {
    const agent = new ScriptedAcpAgent({ ...answering(), initialize: () => ({ result: { protocolVersion: 2, agentCapabilities: {} } }) });
    const result = await session(agent).run(req, { onText: () => undefined });
    expect(result.error?.message).toContain("Agent Client Protocol version 2");
    expect(agent.sent("session/new")).toEqual([]);
    expect(agent.signals).toContain("SIGTERM");
  });

  it("sends the system prompt with the session when the agent takes one, and otherwise ahead of the first message only", async () => {
    const native = new ScriptedAcpAgent({ ...answering("ok"), initialize: () => initialized({ sessionCapabilities: { systemPrompt: {} } }) });
    await session(native).run(req, { onText: () => undefined });
    expect(native.sent("session/new")[0]!.params.systemPrompt).toEqual({ mode: "append", content: [{ type: "text", text: "Be brief." }] });
    expect(native.sent("session/prompt")[0]!.params.prompt).toEqual([{ type: "text", text: "hello" }]);

    const plain = new ScriptedAcpAgent(answering("ok"));
    const chat = session(plain);
    await chat.run(req, { onText: () => undefined });
    await chat.run(req, { onText: () => undefined });
    expect(plain.sent("session/new")[0]!.params.systemPrompt).toBeUndefined();
    expect(plain.sent("session/prompt").map((message) => message.params.prompt)).toEqual([
      [{ type: "text", text: "Be brief." }, { type: "text", text: "hello" }],
      [{ type: "text", text: "hello" }],
    ]);
    expect(plain.sent("initialize")).toHaveLength(1);
  });

  it("records a tool call and its output in the turn's trace", async () => {
    const agent = new ScriptedAcpAgent({
      ...answering(),
      "session/prompt": (_params, self) => {
        self.update({ sessionUpdate: "tool_call", toolCallId: "t1", title: "Reading Plan.md", kind: "read", rawInput: { path: "Plan.md" } });
        self.update({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "in_progress" });
        self.update({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "failed", content: [{ type: "content", content: { type: "text", text: "No such note" } }] });
        self.update(messageChunk("Nothing there."));
        return { result: { stopReason: "end_turn" } };
      },
    });
    const finished: unknown[] = [];
    const result = await session(agent).run(req, { onText: () => undefined, onToolResult: (block, output) => finished.push([block.name, block.input, output.content, output.is_error]) });
    expect(finished).toEqual([["Reading Plan.md", { path: "Plan.md" }, "No such note", true]]);
    expect(result.trace).toHaveLength(1);
    expect(result.text).toBe("Nothing there.");
  });

  it("caps the turn when the agent reaches its request limit and fails it when the agent refuses", async () => {
    const stopping = (stopReason: string) => new ScriptedAcpAgent({ ...answering(), "session/prompt": () => ({ result: { stopReason } }) });
    expect((await session(stopping("max_turn_requests")).run(req, { onText: () => undefined })).capped).toBe(true);
    expect((await session(stopping("refusal")).run(req, { onText: () => undefined })).error?.message).toContain("Scripted agent declined");
  });

  it("asks for a sign-in when the agent reports that authentication is required", async () => {
    const agent = new ScriptedAcpAgent({ ...answering(), "session/new": () => ({ error: { code: -32000, message: "Authentication required" } }) });
    expect((await session(agent).run(req, { onText: () => undefined })).error?.message).toContain("Scripted agent is not signed in");
  });

  it("answers a method it does not implement with method not found", async () => {
    const agent = new ScriptedAcpAgent(answering("ok"));
    const { child, done } = connect(agent);
    child.stdin.write(userLine("hi"));
    await done();
    agent.send({ id: 77, method: "fs/read_text_file", params: { sessionId: "sess-1", path: "/etc/hosts" } });
    await vi.waitFor(() => expect(agent.answer(77)?.error?.code).toBe(-32601));
  });
});

describe("ACP models", () => {
  const configOptions = [
    { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "ask", options: [{ value: "ask", name: "Ask" }] },
    { id: "llm", name: "Model", category: "model", type: "select", currentValue: "a", options: [{ group: "g", name: "Group", options: [{ value: "a", name: "Alpha" }, { value: "b", name: "Beta" }] }] },
  ];
  const offering = () => new ScriptedAcpAgent({
    ...answering("ok"),
    "session/new": () => ({ result: { sessionId: "sess-1", configOptions } }),
    "session/set_config_option": () => ({ result: { configOptions } }),
  });

  it("lists the models the agent reports, without a prompt, and ends the process", async () => {
    const agent = offering();
    expect(await protocol.listModels(() => agent, "/tmp")).toEqual([{ id: "a", label: "Alpha" }, { id: "b", label: "Beta" }]);
    expect(agent.sent("session/prompt")).toEqual([]);
    expect(agent.signals).toContain("SIGTERM");
  });

  it("reads the models without creating a session when the agent supports it", async () => {
    const agent = new ScriptedAcpAgent({ initialize: () => initialized({ sessionCapabilities: { options: {} } }), "session/options": () => ({ result: { configOptions } }) });
    expect(await protocol.listModels(() => agent, "/tmp")).toHaveLength(2);
    expect(agent.sent("session/new")).toEqual([]);
  });

  it("lists nothing when the agent reports no models", async () => {
    expect(await protocol.listModels(() => new ScriptedAcpAgent(answering()), "/tmp")).toEqual([]);
  });

  it("selects the chosen model before the prompt and fails a model the agent does not offer", async () => {
    const agent = offering();
    await session(agent, { model: "b" }).run(req, { onText: () => undefined });
    expect(agent.sent("session/set_config_option")[0]!.params).toEqual({ sessionId: "sess-1", configId: "llm", value: "b" });
    const other = offering();
    expect((await session(other, { model: "gone" }).run(req, { onText: () => undefined })).error?.message).toContain("does not offer the model gone");
    expect(other.sent("session/prompt")).toEqual([]);
  });
});

describe("ACP permission requests", () => {
  const command = { toolCallId: "t1", title: "Tidy up", kind: "execute", rawInput: { command: "ls -la /vault" }, locations: [{ path: "/vault/Plan.md" }] };

  it("shows the user the whole action and approves it once", async () => {
    const seen: AgentAction[] = [];
    const agent = asking(command, ["allow_always", "allow_once", "reject_once"]);
    await session(agent, { confirm: async (action) => { seen.push(action); return true; } }).run(req, { onText: () => undefined });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ agent: "Scripted agent", title: "Tidy up", kind: "execute" });
    expect(seen[0]!.detail).toContain("ls -la /vault");
    expect(seen[0]!.detail).toContain("/vault/Plan.md");
    expect(agent.answer("ask")!.result).toEqual({ outcome: { outcome: "selected", optionId: "id-allow_once" } });
  });

  it("rejects what the user declines, and everything when nobody can be asked", async () => {
    const declined = asking(command, ["allow_once", "reject_once"]);
    await session(declined, { confirm: async () => false }).run(req, { onText: () => undefined });
    expect(declined.answer("ask")!.result.outcome.optionId).toBe("id-reject_once");
    const unattended = asking(command, ["allow_once", "reject_once"]);
    await session(unattended).run(req, { onText: () => undefined });
    expect(unattended.answer("ask")!.result.outcome.optionId).toBe("id-reject_once");
  });

  it("never turns one approval into a standing one", async () => {
    const agent = asking(command, ["allow_always", "reject_once"]);
    const notices: string[] = [];
    await session(agent, { confirm: async () => true }).run(req, { onText: () => undefined, onNotice: (text) => notices.push(text) });
    expect(agent.answer("ask")!.result.outcome.optionId).toBe("id-reject_once");
    expect(notices.join()).toContain("only a standing approval");
  });

  it("cancels a declined action when the only rejection is standing", async () => {
    const agent = asking(command, ["allow_once", "reject_always"]);
    await session(agent, { confirm: async () => false }).run(req, { onText: () => undefined });
    expect(agent.answer("ask")!.result).toEqual({ outcome: { outcome: "cancelled" } });
  });

  it("uses the description from the earlier tool call when the request only names it", async () => {
    const seen: AgentAction[] = [];
    const agent = asking({ toolCallId: "t9" }, ["allow_once", "reject_once"]);
    const { child, events, done } = connect(agent, { confirm: async (action) => { seen.push(action); return true; } });
    const prompt = agent["script"]["session/prompt"]!;
    agent["script"]["session/prompt"] = (params, self) => {
      self.update({ sessionUpdate: "tool_call", toolCallId: "t9", title: "Delete Old.md", kind: "delete", locations: [{ path: "/vault/Old.md" }] });
      return prompt(params, self);
    };
    child.stdin.write(userLine("hi"));
    await done();
    expect(seen[0]).toMatchObject({ title: "Delete Old.md", kind: "delete" });
    expect(events.filter((event) => event.kind === "toolUse")).toHaveLength(1);
  });
});

describe("ACP stop", () => {
  it("cancels the prompt, answers the open permission request as cancelled, and ends the process once the agent settles", async () => {
    let settle: (() => void) | undefined;
    const agent: ScriptedAcpAgent = new ScriptedAcpAgent({
      ...answering(),
      "session/prompt": () => {
        agent.send({ id: "ask", method: "session/request_permission", params: { sessionId: "sess-1", toolCall: { toolCallId: "t1", title: "Run" }, options: [{ optionId: "y", name: "Yes", kind: "allow_once" }] } });
        return new Promise((resolve) => { settle = () => resolve({ result: { stopReason: "cancelled" } }); });
      },
      "session/cancel": () => { void vi.waitFor(() => expect(agent.answer("ask")).toBeDefined()).then(() => settle?.()); return undefined; },
    });
    const asked = vi.fn(() => new Promise<boolean>(() => undefined));
    const chat = session(agent, { confirm: asked });
    const turn = chat.run(req, { onText: () => undefined });
    await vi.waitFor(() => expect(asked).toHaveBeenCalled());
    chat.interrupt();
    expect((await turn).aborted).toBe(true);
    expect(agent.sent("session/cancel")[0]!.params).toEqual({ sessionId: "sess-1" });
    await vi.waitFor(() => expect(agent.answer("ask")?.result).toEqual({ outcome: { outcome: "cancelled" } }));
    await vi.waitFor(() => expect(agent.signals).toEqual(["SIGTERM"]));
    expect(chat.isClosed()).toBe(true);
  });

  it("kills an agent that ignores the cancel and the termination signal", async () => {
    vi.useFakeTimers();
    const agent = new ScriptedAcpAgent({ ...answering(), "session/prompt": () => new Promise(() => undefined) }, ["SIGKILL"]);
    const chat = session(agent);
    const turn = chat.run(req, { onText: () => undefined });
    await vi.waitFor(() => expect(agent.sent("session/prompt")).toHaveLength(1));
    chat.interrupt();
    await turn;
    expect(agent.sent("session/cancel")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(agent.signals.at(-1)).toBe("SIGKILL");
  });
});

describe("ACP session continuity", () => {
  it("resumes a stored session and ignores the history the agent replays", async () => {
    const agent = new ScriptedAcpAgent({
      ...answering("new"),
      initialize: () => initialized({ loadSession: true }),
      "session/load": (_params, self) => { self.update(messageChunk("old"), "stored"); return { result: {} }; },
      "session/prompt": (_params, self) => { self.update(messageChunk("new"), "stored"); return { result: { stopReason: "end_turn" } }; },
    });
    const result = await session(agent, { resumeSessionId: "stored" }).run(req, { onText: () => undefined });
    expect(result.text).toBe("new");
    expect(agent.sent("session/load")[0]!.params.sessionId).toBe("stored");
    expect(agent.sent("session/prompt")[0]!.params).toEqual({ sessionId: "stored", prompt: [{ type: "text", text: "hello" }] });
  });

  it("keeps the restored model when a loaded session omits model options", async () => {
    const agent = new ScriptedAcpAgent({
      ...answering(),
      initialize: () => initialized({ loadSession: true }),
      "session/load": () => ({ result: {} }),
      "session/prompt": (_params, self) => { self.update(messageChunk("Continued"), "stored"); return { result: { stopReason: "end_turn" } }; },
    });
    const result = await session(agent, { resumeSessionId: "stored", model: "b" }).run(req, { onText: () => undefined });
    expect(result.text).toBe("Continued");
    expect(agent.sent("session/set_config_option")).toEqual([]);
  });

  it("reports a session id only when the agent can take the session up again", async () => {
    const ids: string[] = [];
    const run = (agent: ScriptedAcpAgent) => new CliSession({ backend, spawn: () => protocol.connect(agent, options()), onSessionId: (id) => ids.push(id) }).run(req, { onText: () => undefined });
    await run(new ScriptedAcpAgent(answering("a")));
    expect(ids).toEqual([]);
    await run(new ScriptedAcpAgent({ ...answering("a"), initialize: () => initialized({ sessionCapabilities: { resume: {} } }) }));
    expect(ids).toEqual(["sess-1"]);
  });
});

describe("ACP one-shot completion", () => {
  it("returns the reply, declines permission requests, and ends the process", async () => {
    const agent = asking({ toolCallId: "t1", title: "Run" }, ["allow_once", "reject_once"]);
    const prompt = agent["script"]["session/prompt"]!;
    agent["script"]["session/prompt"] = async (params, self) => { const reply = await prompt(params, self); self.update(messageChunk("summary")); return reply!; };
    const spawned: string[][] = [];
    const text = await runCliCompletion({ backend, spawn: (argv) => { spawned.push(argv); return agent; } }, req, "/vault");
    expect(text).toBe("summary");
    expect(spawned).toEqual([["--acp"]]);
    expect(agent.answer("ask")!.result.outcome.optionId).toBe("id-reject_once");
    await vi.waitFor(() => expect(agent.signals).toContain("SIGTERM"));
  });
});

describe("ACP agent check", () => {
  it("reports the agent's own name and version", async () => {
    expect(await protocol.probe(() => new ScriptedAcpAgent(answering()))).toEqual({ loggedIn: true, method: "Scripted agent", version: "4.5.6" });
  });

  it("reports a signed-out agent and a command that does not speak the protocol", async () => {
    const signedOut = new ScriptedAcpAgent({ initialize: () => initialized({ auth: { status: {} } }), "auth/status": () => ({ result: { state: "unauthenticated" } }) });
    expect(await protocol.probe(() => signedOut)).toMatchObject({ loggedIn: false });
    const exits: ScriptedAcpAgent = new ScriptedAcpAgent({ initialize: () => { exits.exit(2); return undefined; } });
    expect((await protocol.probe(() => exits)).problem).toContain("stopped before it answered");
  });
});

describe("ACP command line", () => {
  it.each([
    ["gemini --acp", "gemini", ["--acp"]],
    ['"/Applications/My Agent/bin/agent" acp --name "a \\"b\\""', "/Applications/My Agent/bin/agent", ["acp", "--name", 'a "b"']],
    ["C:\\Tools\\agent.exe '--dir=C:\\My Notes'", "C:\\Tools\\agent.exe", ["--dir=C:\\My Notes"]],
    ["  ", "", []],
  ])("splits %s", (line, binary, args) => {
    const configured = acpBackendFor(() => line);
    expect(configured.binary).toBe(binary);
    expect(configured.buildCompletionArgv({ model: "", cwd: "/" })).toEqual(args);
  });
});
