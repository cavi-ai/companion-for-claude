// The agent turn: stream → execute tool calls → feed results back → re-stream,
// until the model stops asking for tools or the iteration cap is hit. Pure
// orchestration — the provider stream and tool executor are injected, so the
// whole loop unit-tests with fakes (no Obsidian, no network).

import type { RefusalDetails, StreamHandlers, ToolTraceEntry } from "../types";
import type { ApiMessage, AssistantMessage, CompletionRequest, ContentBlock, ToolResultBlock, ToolUseBlock } from "../providers/types";
import { buildHandoffPacket, formatHandoff } from "./handoff";

export interface AgentTurnDeps {
  /** Provider streaming call (AnthropicProvider.stream). */
  stream(req: CompletionRequest, handlers: StreamHandlers): Promise<void>;
  /**
   * Executes one tool call (agent/tools.executeTool, wired to VaultTools).
   * `signal` is the turn's abort signal so a long-running tool can stop when the
   * user hits Stop; tools that can't observe it still run to completion.
   */
  execute(block: ToolUseBlock, signal?: AbortSignal): Promise<ToolResultBlock>;
  /** Loop cap (settings.agentMaxIterations). */
  maxIterations: number;
  signal?: AbortSignal;
}

export interface AgentTurnHandlers {
  onText(delta: string): void;
  onThinking?(delta: string): void;
  /** A short note on what the turn is doing, between tool calls. */
  onProgress?(note: string): void;
  onUsage?: StreamHandlers["onUsage"];
  onTruncated?(): void;
  /** A tool call is about to run (render its chip). */
  onToolStart?(block: ToolUseBlock): void;
  /** A tool call finished (update the chip with its result). */
  onToolResult?(block: ToolUseBlock, result: ToolResultBlock): void;
  /** A user-facing notice line (e.g. iteration cap reached). */
  onNotice?(text: string): void;
}

export interface AgentTurnResult {
  /** All visible text across iterations, joined for the final render/persist. */
  text: string;
  /** Display record of every tool call, for chips + conversation replay. */
  trace: ToolTraceEntry[];
  aborted?: boolean;
  capped?: boolean;
  /** Compact record of what a capped turn already did — resumes unfinished work. */
  handoff?: string;
  /** Set when the model declined; `text` keeps what it streamed first. */
  refusal?: RefusalDetails;
  error?: Error;
}

/** One turn of the chat, whoever executes the tools: the provider loop below or the Claude Code CLI session. */
export interface AgentTurnRunner {
  run(req: CompletionRequest, handlers: AgentTurnHandlers): Promise<AgentTurnResult>;
}

export function providerTurnRunner(deps: AgentTurnDeps): AgentTurnRunner {
  return { run: (req, handlers) => runAgentTurn(deps, req, handlers) };
}

const ARGS_SUMMARY_MAX = 120;
const RESULT_PREVIEW_MAX = 400;
const SUMMARY_KEYS = ["query", "path", "title", "field", "value", "url", "project"] as const;

/** Let the turn settle on Stop even when a provider or tool ignores its signal. */
export async function awaitOrAbort<T>(work: Promise<T>, signal?: AbortSignal): Promise<{ aborted: true } | { aborted: false; value: T }> {
  if (!signal) return { aborted: false, value: await work };
  if (signal.aborted) return { aborted: true };
  return new Promise((resolve, reject) => {
    const onAbort = () => { cleanup(); resolve({ aborted: true }); };
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (value) => { cleanup(); resolve({ aborted: false, value }); },
      (error: unknown) => { cleanup(); reject(error instanceof Error ? error : new Error(String(error))); },
    );
  });
}

/** The subset of input keys toolChipLabel actually reads — small enough to store in full, so replay renders the same chip as live. */
function pick(input: unknown, keys: readonly string[]): Record<string, unknown> | undefined {
  if (input === null || typeof input !== "object") return undefined;
  const record = input as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  let found = false;
  for (const key of keys) {
    if (key in record) {
      out[key] = record[key];
      found = true;
    }
  }
  return found ? out : undefined;
}

export async function runAgentTurn(deps: AgentTurnDeps, req: CompletionRequest, handlers: AgentTurnHandlers): Promise<AgentTurnResult> {
  const messages: ApiMessage[] = [...req.messages];
  const trace: ToolTraceEntry[] = [];
  const segments: string[] = [];
  const joined = () => segments.filter((s) => s.trim().length > 0).join("\n\n");

  for (let iteration = 0; iteration < deps.maxIterations; iteration++) {
    if (deps.signal?.aborted) return { text: joined(), trace, aborted: true };

    // One streaming pass; collect what the model produced.
    let text = "";
    let stopReason: string | undefined;
    let error: Error | undefined;
    let refusal: RefusalDetails | undefined;
    let message: AssistantMessage | undefined;
    const toolUses: ToolUseBlock[] = [];
    let afterServerTool = false;
    const streamed = await awaitOrAbort(deps.stream(
      { ...req, messages },
      {
        onText: (delta) => {
          if (deps.signal?.aborted) return;
          // Text after a provider-run tool starts a new paragraph, as it does after a client tool.
          const added = afterServerTool && text.trim() ? `\n\n${delta}` : delta;
          afterServerTool = false;
          text += added;
          handlers.onText(added);
        },
        onServerTool: ({ call, result }) => {
          if (deps.signal?.aborted) return;
          if (!result) {
            handlers.onToolStart?.(call);
            return;
          }
          afterServerTool = true;
          handlers.onToolResult?.(call, result);
          trace.push(toTraceEntry(call, result));
        },
        ...(handlers.onThinking ? { onThinking: (d: string) => handlers.onThinking?.(d) } : {}),
        onProgress: (note) => handlers.onProgress?.(note),
        ...(handlers.onUsage ? { onUsage: (u: Parameters<NonNullable<StreamHandlers["onUsage"]>>[0]) => handlers.onUsage?.(u) } : {}),
        ...(handlers.onTruncated ? { onTruncated: () => handlers.onTruncated?.() } : {}),
        onToolUse: (block) => { if (!deps.signal?.aborted) toolUses.push(block); },
        onMessage: (finished) => (message = finished),
        onStopReason: (reason) => (stopReason = reason),
        onRefusal: (details) => (refusal = details),
        onError: (err) => (error = err),
      },
    ), deps.signal);
    segments.push(text);
    if (streamed.aborted || deps.signal?.aborted) return { text: joined(), trace, aborted: true };
    if (error) return { text: joined(), trace, error };
    // Tool calls streamed before a refusal are incomplete work and never run.
    if (refusal) return { text: joined(), trace, refusal };
    // The provider paused a long run of its own tools: it goes on from its reply, sent back as it is.
    if (stopReason === "pause_turn" && message) {
      messages.push({ role: "assistant", content: message.content });
      continue;
    }
    if (stopReason !== "tool_use" || toolUses.length === 0) return { text: joined(), trace };

    // Execute the requested tools in arrival order and build the next exchange.
    const results: ToolResultBlock[] = [];
    for (const block of toolUses) {
      if (deps.signal?.aborted) return { text: joined(), trace, aborted: true };
      handlers.onToolStart?.(block);
      let result: ToolResultBlock;
      try {
        const executed = await awaitOrAbort(deps.execute(block, deps.signal), deps.signal);
        if (executed.aborted) return { text: joined(), trace, aborted: true };
        result = executed.value;
      } catch (err) {
        // The executor is contracted to never throw (executeTool maps errors to
        // is_error results), but a mis-wired or custom executor must not kill the
        // turn with no AgentTurnResult: surface it as a tool error and continue.
        result = { type: "tool_result", tool_use_id: block.id, content: err instanceof Error ? err.message : String(err), is_error: true };
      }
      handlers.onToolResult?.(block, result);
      trace.push(toTraceEntry(block, result));
      results.push(result);
    }
    if (deps.signal?.aborted) return { text: joined(), trace, aborted: true };

    // A finished message goes back unchanged: its thinking blocks are only valid that way.
    messages.push({ role: "assistant", content: message?.content ?? replyBlocks(text, toolUses) });
    messages.push({ role: "user", content: results });
  }

  const handoff = formatHandoff(buildHandoffPacket(trace, deps.maxIterations));
  handlers.onNotice?.(`Stopped after ${deps.maxIterations} tool iterations — press Continue below to pick up where it left off.`);
  return { text: joined(), trace, capped: true, handoff };
}

/** The reply of a provider that reports no finished message; local-only fields (parseError) are left out. */
function replyBlocks(text: string, toolUses: ToolUseBlock[]): ContentBlock[] {
  return [
    ...(text.trim().length > 0 ? [{ type: "text", text } as ContentBlock] : []),
    ...toolUses.map(({ type, id, name, input }) => ({ type, id, name, input })),
  ];
}

export function toTraceEntry(block: ToolUseBlock, result: ToolResultBlock): ToolTraceEntry {
  const reduced = pick(block.input, SUMMARY_KEYS);
  const args = safeJson(block.input);
  return {
    name: block.name,
    argsSummary: reduced ? safeJson(reduced) : args.length > ARGS_SUMMARY_MAX ? `${args.slice(0, ARGS_SUMMARY_MAX)}…` : args,
    resultPreview: result.content.length > RESULT_PREVIEW_MAX ? `${result.content.slice(0, RESULT_PREVIEW_MAX)}…` : result.content,
    ok: !result.is_error,
  };
}

/** `JSON.stringify` that never throws — a circular/odd input must not abort the turn. */
function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}
