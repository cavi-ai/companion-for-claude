// JSON-RPC 2.0 over an agent's stdin and stdout, one message per line, in both directions.
// Transport: https://agentclientprotocol.com/protocol/v1/transports

import type { CliChild } from "../session";
import { ACP_ERROR, type AcpMessage } from "./protocol";

export class AcpError extends Error {
  constructor(message: string, readonly code: number) {
    super(message);
  }
}

export interface AcpHandlers {
  notification(method: string, params: unknown): void;
  /** Resolves with the result, or throws an AcpError to answer with that error. */
  request(method: string, params: unknown): Promise<unknown>;
}

interface Pending { resolve: (value: unknown) => void; reject: (error: Error) => void }

export class AcpConnection {
  private readonly pending = new Map<string | number, Pending>();
  private readonly decoder = new TextDecoder();
  private buffer = "";
  private nextId = 0;
  private failure: Error | null = null;

  constructor(private readonly child: CliChild, private readonly handlers: AcpHandlers) {
    child.stdout.on("data", (chunk) => this.read(chunk));
    child.stdin.on?.("error", (error) => this.fail(new Error(`Could not write to the agent: ${error.message}`)));
    child.on("error", (error) => this.fail(new Error(`The agent failed to start: ${error.message}`)));
    child.on("close", (code) => this.fail(new Error(`The agent stopped before it answered (code ${code ?? "?"}).`)));
  }

  request<T>(method: string, params: unknown): Promise<T> {
    if (this.failure) return Promise.reject(this.failure);
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
      this.send({ id, method, params });
    });
  }

  notify(method: string, params: unknown): void {
    if (!this.failure) this.send({ method, params });
  }

  private send(message: AcpMessage): void {
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`, (error) => {
      if (error) this.fail(new Error(`Could not write to the agent: ${error.message}`));
    });
  }

  private fail(error: Error): void {
    this.failure ??= error;
    for (const { reject } of this.pending.values()) reject(error);
    this.pending.clear();
  }

  private read(chunk: unknown): void {
    this.buffer += typeof chunk === "string" ? chunk : this.decoder.decode(chunk as Uint8Array, { stream: true });
    let newline: number;
    while ((newline = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (line) this.receive(line);
    }
  }

  private receive(line: string): void {
    let message: AcpMessage;
    try {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed !== "object" || parsed === null) return;
      message = parsed;
    } catch (error) {
      console.debug("Claude Companion: ACP agent wrote a line that is not JSON", error);
      return;
    }
    const { id, method } = message;
    if (method !== undefined) {
      if (id === undefined || id === null) this.handlers.notification(method, message.params);
      else void this.answer(id, method, message.params);
      return;
    }
    if (id === undefined || id === null) return;
    const waiting = this.pending.get(id);
    if (!waiting) return;
    this.pending.delete(id);
    if (message.error) waiting.reject(new AcpError(message.error.message ?? "The agent reported an error.", message.error.code ?? ACP_ERROR.internal));
    else waiting.resolve(message.result);
  }

  private async answer(id: string | number, method: string, params: unknown): Promise<void> {
    let reply: AcpMessage;
    try {
      reply = { id, result: await this.handlers.request(method, params) };
    } catch (error) {
      reply = { id, error: { code: error instanceof AcpError ? error.code : ACP_ERROR.internal, message: error instanceof Error ? error.message : String(error) } };
    }
    if (!this.failure) this.send(reply);
  }
}
