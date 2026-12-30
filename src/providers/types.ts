// Provider abstraction: a uniform interface over Claude (Anthropic API) and
// local models (Ollama). Lets the plugin route cheap/bulk work (summarizing,
// tagging, ingestion) to a local model while reserving Claude for high-value
// reasoning — without the rest of the app caring which backend answered.

import type { TokenUsage } from "../claude/sse";
import type { ModelCapabilities } from "../models/catalog";
import type { ChatMessage, RefusalDetails, StreamHandlers } from "../types";
import type { BatchCapability } from "./batches";

export type ProviderId = "anthropic" | "ollama" | "openai-compat" | "device" | "claude-cli" | "codex-cli" | "opencode-cli" | "agy-cli" | "acp-cli";

/** A role describes *what* a request is for, so the router can pick a backend. */
export type TaskRole = "chat" | "utility";

// ----- content blocks (Anthropic tool-use wire format) -----

export interface TextBlock {
  type: "text";
  text: string;
  /** The sources behind the text, as the provider sent them. */
  citations?: unknown[] | null;
}

/** A tool invocation requested by the model (from a `tool_use` content block). */
export interface ToolUseBlock {
  type: "tool_use";
  id: string;
  name: string;
  input: Record<string, unknown>;
  /** Set when the streamed input JSON failed to parse — executor should return is_error. */
  parseError?: string;
}

/** The outcome of one tool call, sent back in the next user message. */
export interface ToolResultBlock {
  type: "tool_result";
  tool_use_id: string;
  content: string;
  is_error?: boolean;
}

/** The web tools a provider can run on its own servers. */
export type ServerToolName = "web_search" | "web_fetch";

/** A call the provider answers in this reply or a continuation. */
export interface ServerToolUseBlock {
  type: "server_tool_use";
  id: string;
  name: string;
  input: Record<string, unknown>;
}

/** What a provider-run tool returned; it goes back unchanged. */
export interface ServerToolResultBlock {
  type: "web_search_tool_result" | "web_fetch_tool_result";
  tool_use_id: string;
  content: unknown;
}

/** Progress of a provider-run call, in the shapes used for client calls; `result` is set once it has finished. */
export interface ServerToolStep {
  call: ToolUseBlock;
  result?: ToolResultBlock;
}

/** Base64-embedded media source (images and PDFs). */
export interface Base64Source {
  type: "base64";
  media_type: string;
  data: string;
}

export interface ImageBlock {
  type: "image";
  source: Base64Source;
}

/** A PDF attached to a user turn. */
export interface DocumentBlock {
  type: "document";
  source: Base64Source;
}

/** Reasoning before an answer or a tool call. The signature ties it to what came before it, so it goes back unchanged. */
export interface ThinkingBlock {
  type: "thinking";
  thinking: string;
  signature: string;
}

/** Reasoning the provider returned encrypted. */
export interface RedactedThinkingBlock {
  type: "redacted_thinking";
  data: string;
}

export type ContentBlock = ThinkingBlock | RedactedThinkingBlock | TextBlock | ToolUseBlock | ToolResultBlock | ServerToolUseBlock | ServerToolResultBlock | ImageBlock | DocumentBlock;

/**
 * A message as sent to a provider. `content` is a plain string for ordinary
 * turns, or content blocks during an agent (tool-use) exchange. `ChatMessage`
 * is assignable, so existing call sites pass through unchanged.
 */
export interface ApiMessage {
  role: ChatMessage["role"];
  content: string | ContentBlock[];
}

/** A finished reply: its content blocks in order and unchanged, why it ended, and what it used. */
export interface AssistantMessage {
  content: ContentBlock[];
  stopReason: string | null;
  /** Set when the model declined the request. */
  stopDetails?: RefusalDetails;
  usage: TokenUsage;
}

/** Flatten a message's content to plain text (for backends without tool use). */
export function textContent(content: string | ContentBlock[]): string {
  if (typeof content === "string") return content;
  return content
    .filter((b): b is TextBlock => b.type === "text")
    .map((b) => b.text)
    .join("\n");
}

/** A tool definition in the Anthropic Messages API shape. */
export interface AnthropicToolDef {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

export interface CompletionRequest {
  system: string;
  messages: ApiMessage[];
  /** Tools offered to the model (Anthropic only; ignored by other providers). */
  tools?: AnthropicToolDef[];
  /** Tools the provider is asked to run itself; only a provider that has them reads this. */
  serverTools?: ServerToolName[];
  model: string;
  /** What the model was reported to accept when the turn started, so every request of the turn has one shape. Unset: looked up per request. */
  modelCapabilities?: ModelCapabilities;
  maxTokens: number;
  signal?: AbortSignal;
  /** Lower = more deterministic. Used for utility tasks like tagging. */
  temperature?: number;
  /** Request a structured JSON response when the provider supports it. */
  responseFormat?: "json";
  /** JSON Schema for the reply: Ollama constrains output with it; every other provider adds it to the system prompt. */
  responseSchema?: Record<string, unknown>;
  /** Extended-thinking config for the request body (model-aware; built by chatControls). */
  thinking?: { type: "adaptive" } | { type: "enabled"; budget_tokens: number } | { type: "disabled" } | { type: "between_tools" };
  /** What thinking blocks hold: summarized reasoning, nothing, or progress notes between tool calls. */
  thinkingDisplay?: "summarized" | "omitted" | "updates";
  /** `output_config` (currently just `effort`) for models that support it. */
  outputConfig?: { effort: string };
}

export interface ProviderStatus {
  ok: boolean;
  /** Human-readable detail (model list, error, etc.). */
  detail: string;
}

export interface Provider {
  readonly id: ProviderId;
  readonly label: string;
  /** True if the provider has what it needs to run (key / reachable host). */
  hasCredentials(): boolean;
  /** True when the provider round-trips tool_use/tool_result — gates agent mode. */
  readonly supportsTools?: boolean;
  /** Per-model capability flags ("tools", "thinking", …) when the provider can report them. */
  capabilities?(model: string): Promise<readonly string[]>;
  /** Stream a completion, calling handlers as text arrives. */
  stream(req: CompletionRequest, handlers: StreamHandlers): Promise<void>;
  /** Buffered completion. */
  complete(req: CompletionRequest): Promise<string>;
  /** Set when the provider can answer requests in batches with the current credential. */
  readonly batches?: BatchCapability | undefined;
  /** Lightweight reachability / auth check for the settings "Test" button. */
  test(): Promise<ProviderStatus>;
}

/** The transport failed before it could send the request. */
export class RequestNotSentError extends Error {
  constructor(cause: Error) {
    super(cause.message, { cause });
    this.name = "RequestNotSentError";
  }
}

export class ProviderError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "ProviderError";
  }
}

export function isAbort(err: unknown): boolean {
  return err instanceof DOMException && err.name === "AbortError";
}
