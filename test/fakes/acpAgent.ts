import { EventEmitter } from "node:events";

type Message = { id?: number | string; method?: string; params?: any; result?: any; error?: { code: number; message: string } };
type Reply = { result: unknown } | { error: { code: number; message: string } };

/** An ACP agent process driven by a script of method handlers; every message Companion writes is recorded. */
export class ScriptedAcpAgent extends EventEmitter {
  readonly received: Message[] = [];
  readonly signals: string[] = [];
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  stdinEnded = false;
  private closed = false;

  constructor(
    private readonly script: Record<string, (params: any, agent: ScriptedAcpAgent) => Reply | Promise<Reply> | undefined>,
    private readonly exitsOn: readonly string[] = ["SIGTERM", "SIGKILL"],
  ) { super(); }

  readonly stdin = {
    write: (chunk: string, done?: (error?: Error | null) => void): boolean => {
      for (const line of chunk.split("\n").filter(Boolean)) void this.receive(JSON.parse(line) as Message);
      done?.(null);
      return true;
    },
    end: (): void => { this.stdinEnded = true; },
  };

  kill(signal = "SIGTERM"): boolean {
    this.signals.push(signal);
    if (this.exitsOn.includes(signal)) this.exit(null);
    return true;
  }

  exit(code: number | null): void {
    if (this.closed) return;
    this.closed = true;
    this.emit("exit", code);
    this.emit("close", code);
  }

  send(message: Record<string, unknown>): void {
    this.stdout.emit("data", Buffer.from(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`));
  }

  update(update: Record<string, unknown>, sessionId = "sess-1"): void {
    this.send({ method: "session/update", params: { sessionId, update } });
  }

  sent(method: string): Message[] {
    return this.received.filter((message) => message.method === method);
  }

  /** What Companion answered to the request this agent sent with `id`. */
  answer(id: number | string): Message | undefined {
    return this.received.find((message) => message.id === id && message.method === undefined);
  }

  private async receive(message: Message): Promise<void> {
    this.received.push(message);
    if (message.method === undefined || message.id === undefined) {
      if (message.method) await this.script[message.method]?.(message.params, this);
      return;
    }
    await Promise.resolve();
    const reply = await (this.script[message.method]?.(message.params, this) ?? { error: { code: -32601, message: "Method not found" } });
    if (!this.closed) this.send({ id: message.id, ...reply });
  }
}

export const initialized = (agentCapabilities: Record<string, unknown> = {}): Reply => ({
  result: { protocolVersion: 1, agentCapabilities, agentInfo: { name: "scripted", title: "Scripted agent", version: "4.5.6" }, authMethods: [] },
});

export const messageChunk = (text: string, messageId?: string): Record<string, unknown> => ({
  sessionUpdate: "agent_message_chunk", content: { type: "text", text }, ...(messageId ? { messageId } : {}),
});

/** Session setup that succeeds; tests override the methods they are about. */
export const answering = (...texts: string[]): ConstructorParameters<typeof ScriptedAcpAgent>[0] => ({
  initialize: () => initialized(),
  "session/new": () => ({ result: { sessionId: "sess-1" } }),
  "session/prompt": (_params, agent) => {
    for (const text of texts) agent.update(messageChunk(text));
    return { result: { stopReason: "end_turn" } };
  },
});
