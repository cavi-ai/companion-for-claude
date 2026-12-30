// Presents an ACP agent process as a CliChild: user lines in on stdin, one chat event per line out on stdout.
// CliSession and one-shot completions drive it like any other CLI.

import type { CliProtocolOptions } from "../backends/types";
import type { CliChild, CliChildStream } from "../session";
import type { CliEvent } from "../streamJson";
import { AcpClient } from "./client";
import type { PermissionOutcome, PermissionRequest } from "./protocol";
import { optionFor, TurnUpdates } from "./updates";

const EXIT_GRACE_MS = 2_000;

/** Ends an agent: closes its input, asks it to terminate, and kills it when it stays. */
export function endAgent(child: CliChild): void {
  const timer = window.setTimeout(() => child.kill("SIGKILL"), EXIT_GRACE_MS);
  child.on("exit", () => window.clearTimeout(timer));
  child.on("error", () => window.clearTimeout(timer));
  child.stdin.end();
  child.kill("SIGTERM");
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const result = (subtype: string, error = ""): CliEvent => ({ kind: "result", subtype, text: error, sessionId: "", isError: error !== "" });

/** The text blocks of a stream-json user line. */
function userTexts(line: string): string[] {
  const { message } = JSON.parse(line) as { message: { content: { type: string; text?: string }[] } };
  return message.content.flatMap((block) => (block.type === "text" && block.text ? [block.text] : []));
}

export class AcpAgentProcess implements CliChild {
  private readonly sinks: ((chunk: unknown) => void)[] = [];
  private readonly updates = new TurnUpdates();
  private readonly client: AcpClient;
  private readonly ready: Promise<void>;
  private readonly cancelled: Promise<PermissionOutcome>;
  private cancelPermissions!: () => void;
  private unsentSystemPrompt = "";
  private opened = false;
  private busy = false;
  /** True while a prompt runs; a loaded session replays its history before that. */
  private live = false;
  private stopping = false;
  private inputEnded = false;
  private ended = false;

  readonly stdout: CliChildStream = { on: (_event, listener) => { this.sinks.push(listener); } };
  readonly stderr: CliChildStream;
  readonly stdin: CliChild["stdin"] = {
    write: (line, done) => {
      void this.turn(line);
      done?.(null);
      return true;
    },
    end: () => {
      this.inputEnded = true;
      if (!this.busy) this.child.stdin.end();
    },
  };

  constructor(private readonly child: CliChild, private readonly options: CliProtocolOptions) {
    this.stderr = child.stderr;
    this.cancelled = new Promise((resolve) => { this.cancelPermissions = () => resolve({ outcome: "cancelled" }); });
    // Any output shows the agent is alive, including messages the chat does not render.
    child.stdout.on("data", () => this.write("\n"));
    this.client = new AcpClient(child, {
      update: (update) => { if (this.live) this.emit(...this.updates.events(update)); },
      permission: (request) => this.decide(request),
    });
    this.ready = this.open();
    this.ready.catch(() => undefined);
  }

  on(event: "exit" | "close", listener: (code: number | null) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  on(event: "exit" | "close" | "error", listener: ((code: number | null) => void) | ((error: Error) => void)): unknown {
    if (event === "error") return this.child.on("error", listener as (error: Error) => void);
    const exited = listener as (code: number | null) => void;
    return event === "exit" ? this.child.on("exit", exited) : this.child.on("close", exited);
  }

  /** SIGINT cancels the running prompt and ends the process when the agent confirms; other signals also go to the process. */
  kill(signal = "SIGTERM"): boolean {
    if (this.busy) this.cancel();
    if (signal !== "SIGINT") return this.child.kill(signal);
    return this.live || this.child.kill("SIGTERM");
  }

  private cancel(): void {
    if (this.stopping) return;
    this.stopping = true;
    if (this.live) this.client.cancel();
    this.cancelPermissions();
  }

  private async open(): Promise<void> {
    await this.client.initialize();
    const { mcp, resumeSessionId, cwd, model, systemPrompt } = this.options;
    const session = await this.client.open({ cwd, model, systemPrompt, ...(mcp ? { mcp } : {}), ...(resumeSessionId ? { resumeSessionId } : {}) });
    this.opened = true;
    this.unsentSystemPrompt = session.unsentSystemPrompt;
    if (session.resumable) this.emit({ kind: "init", sessionId: this.client.sessionId ?? "", model, tools: [], mcp: [] });
    if (mcp && !session.vaultTools) this.emit({ kind: "notice", text: `${this.client.name} cannot connect to MCP servers over HTTP, so vault tools are off in this chat.` });
  }

  private async turn(line: string): Promise<void> {
    if (this.ended) {
      this.emit(result("error", "The agent has stopped. Send again to start a new session."));
      return;
    }
    this.busy = true;
    try {
      await this.ready;
      if (this.stopping) return;
      const texts = [...(this.unsentSystemPrompt.trim() ? [this.unsentSystemPrompt] : []), ...userTexts(line)];
      this.unsentSystemPrompt = "";
      this.live = true;
      const { stopReason } = await this.client.prompt(texts);
      this.finish(stopReason);
    } catch (error) {
      this.emit(result("error", errorText(error)));
    } finally {
      this.live = false;
      this.busy = false;
      if (!this.opened || this.stopping || this.inputEnded) this.end();
    }
  }

  private finish(stopReason: string): void {
    switch (stopReason) {
      case "max_turn_requests":
        this.emit(result("error_max_turns"));
        return;
      case "refusal":
        this.emit(result("refusal", `${this.client.name} declined to continue.`));
        return;
      case "cancelled":
        this.emit(result("cancelled", `${this.client.name} cancelled the turn.`));
        return;
      case "max_tokens":
        this.emit({ kind: "notice", text: `${this.client.name} reached its output limit, so the reply may be cut short.` });
    }
    this.emit(result("success"));
  }

  private async decide({ toolCall, options }: PermissionRequest): Promise<PermissionOutcome> {
    this.emit(...this.updates.toolEvents(toolCall));
    const { confirm } = this.options;
    const ask = async (): Promise<PermissionOutcome> => {
      const allowed = this.live && !!confirm && await confirm(this.updates.action(this.client.name, toolCall.toolCallId));
      const approval = allowed ? optionFor(options, true) : undefined;
      if (allowed && !approval) this.emit({ kind: "notice", text: `${this.client.name} offered only a standing approval for this action, so it was declined.` });
      const choice = approval ?? optionFor(options, false);
      return choice ? { outcome: "selected", optionId: choice.optionId } : { outcome: "cancelled" };
    };
    return this.stopping ? this.cancelled : Promise.race([this.cancelled, ask()]);
  }

  private end(): void {
    if (this.ended) return;
    this.ended = true;
    endAgent(this.child);
  }

  private emit(...events: CliEvent[]): void {
    for (const event of events) this.write(`${JSON.stringify(event)}\n`);
  }

  private write(chunk: string): void {
    for (const sink of this.sinks) sink(chunk);
  }
}
