// Token + context-window accounting for the chat usage display. Pure/testable.
//
// Real token counts come back from the API (usage events). Before a request,
// we show an *estimate* so users see how full the context window is getting —
// important when paying per token with an API key.

import { mergeUsage, type TokenUsage } from "../claude/sse";
import { ratesFor, type ModelPrice } from "../models/prices";
import type { CompletionRequest } from "../providers/types";

/** Assumed until a provider reports usage for a model; low, so a dense tokenizer is not underestimated. */
const DEFAULT_CHARS_PER_TOKEN = 2.8;

/** A ratio outside this range means the reported input does not cover the whole request, as with a truncated prompt. */
const PLAUSIBLE_CHARS_PER_TOKEN = { min: 0.25, max: 8 };

/** Token estimate for the pre-send gauge, never for billing. `charsPerToken` is the ratio observed for the model. */
export function estimateTokens(text: string, charsPerToken?: number): number {
  return estimateTokensForChars(text.length, charsPerToken);
}

/** Token estimate for a character count, without materializing a string of that length. */
export function estimateTokensForChars(charCount: number, charsPerToken = DEFAULT_CHARS_PER_TOKEN): number {
  if (charCount <= 0) return 0;
  return Math.ceil(charCount / charsPerToken);
}

/** The characters a request sends as text, or null when it includes media or opaque provider data. */
export function requestChars({ system, messages, tools }: Pick<CompletionRequest, "system" | "messages" | "tools">): number | null {
  let chars = system.length + (tools?.length ? JSON.stringify(tools).length : 0);
  for (const { content } of messages) {
    if (typeof content === "string") {
      chars += content.length;
      continue;
    }
    for (const block of content) {
      switch (block.type) {
        case "text":
          chars += block.text.length;
          break;
        case "tool_result":
          chars += block.content.length;
          break;
        case "tool_use":
        case "server_tool_use":
          chars += block.name.length + JSON.stringify(block.input).length;
          break;
        default:
          return null;
      }
    }
  }
  return chars;
}

/** Every token a request sent: fresh, read from the cache, and written to it. */
const sentTokens = (usage: TokenUsage): number => (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0);

/** The characters per token a reported usage gives for a request; null when it cannot be measured. */
export function observedCharsPerToken(chars: number, usage: TokenUsage): number | null {
  const tokens = sentTokens(usage);
  if (chars <= 0 || tokens <= 0) return null;
  const ratio = Math.round((chars / tokens) * 100) / 100;
  return ratio >= PLAUSIBLE_CHARS_PER_TOKEN.min && ratio <= PLAUSIBLE_CHARS_PER_TOKEN.max ? ratio : null;
}

export interface ContextGauge {
  used: number;
  window: number;
  /** 0..1 fraction of the window consumed. */
  fraction: number;
  /** Tokens left for input given the reserved output budget. */
  remaining: number;
}

/** Build the pre-send context gauge from estimated input + reserved output against a reported window. */
export function contextGauge(estimatedInput: number, reservedOutput: number, contextWindow: number): ContextGauge {
  const used = estimatedInput + reservedOutput;
  const fraction = Math.min(1, used / contextWindow);
  return { used, window: contextWindow, fraction, remaining: Math.max(0, contextWindow - used) };
}

/** The request a usage report belongs to; every report of one request carries the same object. */
export interface RequestRef {
  provider: string;
  model: string;
}

/** Usage as reported for a request. Without `request`, the backend reports a turn as a whole. */
export interface ReportedUsage extends TokenUsage {
  request?: RequestRef;
}

/** Fold one report into a turn's usage: reports of the same request merge, a new request is added. */
export function foldUsage(reported: readonly ReportedUsage[], part: ReportedUsage): ReportedUsage[] {
  const last = reported.at(-1);
  if (!last || last.request !== part.request) return [...reported, part];
  return [...reported.slice(0, -1), { ...mergeUsage(last, part), ...(part.request ? { request: part.request } : {}) }];
}

export interface SessionUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  /** Tokens written to the prompt cache. */
  cacheWriteTokens: number;
  requests: readonly ReportedUsage[];
}

export const EMPTY_SESSION: SessionUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, requests: [] };

/** Add one request's usage to the running session total. */
export function addUsage(session: SessionUsage, u: ReportedUsage): SessionUsage {
  return {
    inputTokens: session.inputTokens + (u.input_tokens ?? 0),
    outputTokens: session.outputTokens + (u.output_tokens ?? 0),
    cacheReadTokens: session.cacheReadTokens + (u.cache_read_input_tokens ?? 0),
    cacheWriteTokens: session.cacheWriteTokens + (u.cache_creation_input_tokens ?? 0),
    requests: [...session.requests, u],
  };
}

/** One request's cost in USD at the rates its input size selects. `input_tokens` excludes cache reads and writes; a bucket used without a rate has no cost. */
function requestCost(usage: TokenUsage, price: ModelPrice): number | null {
  const rates = ratesFor(price, sentTokens(usage));
  const buckets: [number | undefined, number | undefined][] = [
    [usage.input_tokens, rates.input],
    [usage.output_tokens, rates.output],
    [usage.cache_read_input_tokens, rates.cacheRead],
    [usage.cache_creation_input_tokens, rates.cacheWrite],
  ];
  let usd = 0;
  for (const [tokens, rate] of buckets) {
    if (!tokens) continue;
    if (rate === undefined) return null;
    usd += (tokens / 1_000_000) * rate;
  }
  return usd;
}

/** Approximate session cost in USD, summed per request; null when any request has no known cost. */
export function sessionCost(session: SessionUsage, priceOf: (request: RequestRef) => ModelPrice | null): number | null {
  let usd = 0;
  for (const usage of session.requests) {
    const price = usage.request ? priceOf(usage.request) : null;
    const cost = price && requestCost(usage, price);
    if (cost === null) return null;
    usd += cost;
  }
  return usd;
}

/** Compact human formatting: 1234 → "1.2k", 1_200_000 → "1.2M". */
export function formatTokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

export function formatCost(usd: number): string {
  if (usd === 0) return "$0.00";
  if (usd < 0.01) return "<$0.01";
  return `$${usd.toFixed(2)}`;
}
