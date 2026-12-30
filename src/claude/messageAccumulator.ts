// Builds the finished assistant message from Messages API stream events. Each block keeps every
// field the API sent, so the message can go back in a later request unchanged. Pure.

import type { ApiMessage, AssistantMessage, ContentBlock, ServerToolStep, ThinkingBlock, ToolUseBlock } from "../providers/types";
import type { RefusalDetails } from "../types";
import { citationLinks, citedDocument, type CitedDocument } from "./citations";
import type { SseEvent, TokenUsage } from "./sse";

/** A content block as the API sends it, fields this plugin does not read included. */
type WireBlock = Record<string, unknown> & { type: string };

interface OpenBlock {
  block: WireBlock;
  /** Tool input arrives as fragments of one JSON text. */
  json: string;
}

/** What an event completed: a block, a step of a tool the provider runs, or the source links after a cited text. */
export type CompletedItem = ToolUseBlock | ThinkingBlock | ({ type: "server_tool" } & ServerToolStep) | { type: "citations"; links: string };

/** Holds deltas that carry no block index. */
const NO_INDEX = -1;

export class MessageAccumulator {
  private readonly blocks: WireBlock[] = [];
  private readonly open = new Map<number, OpenBlock>();
  private stopReason: string | null = null;
  private stopDetails: RefusalDetails | undefined;
  private readonly documents: CitedDocument[] = [];
  private readonly serverCalls = new Map<string, ToolUseBlock>();
  usage: TokenUsage = {};

  /** Citations include the request's documents, and a continuation can finish its pending server calls. */
  constructor(messages: readonly ApiMessage[] = []) {
    for (const { content } of messages) {
      if (typeof content === "string") continue;
      for (const block of content) {
        const document = citedDocument(block);
        if (document) this.documents.push(document);
        if (block.type === "server_tool_use") {
          const { id, name, input } = block;
          this.serverCalls.set(id, { type: "tool_use", id, name, input });
        } else if (block.type === "web_search_tool_result" || block.type === "web_fetch_tool_result") {
          this.serverCalls.delete(block.tool_use_id);
        }
      }
    }
  }

  /** Apply one stream event. Returns what it completed, if anything. */
  apply(event: SseEvent): CompletedItem | undefined {
    const index = event.index ?? NO_INDEX;
    if (event.type === "content_block_start" && event.content_block?.type) {
      return this.serverResult(this.start(index, event.content_block as WireBlock).block);
    } else if (event.type === "content_block_delta" && event.delta) {
      this.extend(index, event.delta);
    } else if (event.type === "content_block_stop") {
      return this.stop(index);
    } else if (event.type === "message_delta") {
      if (event.delta?.stop_reason) this.stopReason = event.delta.stop_reason;
      if (this.stopReason === "refusal") this.stopDetails = refusalDetails(event.delta?.stop_details);
    }
    return undefined;
  }

  /** Everything received so far; complete once the stream has ended. */
  message(): AssistantMessage {
    return {
      content: this.blocks.map((block) => ({ ...block }) as unknown as ContentBlock),
      stopReason: this.stopReason,
      ...(this.stopDetails ? { stopDetails: this.stopDetails } : {}),
      usage: { ...this.usage },
    };
  }

  private start(index: number, content: WireBlock): OpenBlock {
    this.open.delete(NO_INDEX);
    const opened: OpenBlock = { block: { ...content }, json: "" };
    this.blocks.push(opened.block);
    this.open.set(index, opened);
    return opened;
  }

  private extend(index: number, delta: NonNullable<SseEvent["delta"]>): void {
    if (delta.type === "text_delta") {
      const { block } = this.open.get(index) ?? this.start(index, { type: "text", text: "" });
      block.text = `${asText(block.text)}${delta.text ?? ""}`;
      return;
    }
    if (delta.type === "thinking_delta") {
      const { block } = this.open.get(index) ?? this.start(index, { type: "thinking", thinking: "", signature: "" });
      block.thinking = `${asText(block.thinking)}${delta.thinking ?? ""}`;
      return;
    }
    const opened = this.open.get(index);
    if (!opened) return;
    if (delta.type === "signature_delta") opened.block.signature = `${asText(opened.block.signature)}${delta.signature ?? ""}`;
    else if (delta.type === "input_json_delta") opened.json += delta.partial_json ?? "";
    else if (delta.type === "citations_delta" && delta.citation) opened.block.citations = [...(Array.isArray(opened.block.citations) ? (opened.block.citations as unknown[]) : []), delta.citation];
  }

  /** The outcome of a call the provider ran; result blocks arrive whole. */
  private serverResult(block: WireBlock): CompletedItem | undefined {
    if (block.type !== "web_search_tool_result" && block.type !== "web_fetch_tool_result") return undefined;
    const document = citedDocument(block);
    if (document) this.documents.push(document);
    const call = this.serverCalls.get(asText(block.tool_use_id));
    if (!call) return undefined;
    this.serverCalls.delete(call.id);
    return { type: "server_tool", call, result: { type: "tool_result", tool_use_id: call.id, ...serverOutcome(block.content) } };
  }

  private stop(index: number): CompletedItem | undefined {
    const opened = this.open.get(index);
    this.open.delete(index);
    if (!opened) return undefined;
    const { block } = opened;
    if (block.type === "thinking") return { type: "thinking", thinking: asText(block.thinking), signature: asText(block.signature) };
    if (block.type === "text") {
      const links = citationLinks(block.citations, this.documents);
      return links ? { type: "citations", links } : undefined;
    }
    // Calls to the client's tools and to the provider's own stream their input the same way.
    if (block.type !== "tool_use" && block.type !== "server_tool_use") return undefined;
    let parseError: string | undefined;
    const raw = opened.json.trim();
    if (raw.length > 0) {
      try {
        block.input = JSON.parse(raw) as unknown;
      } catch (err) {
        parseError = `Tool input was not valid JSON: ${err instanceof Error ? err.message : String(err)}`;
      }
    }
    block.input ??= {};
    const call: ToolUseBlock = { type: "tool_use", id: asText(block.id), name: asText(block.name), input: block.input as Record<string, unknown>, ...(parseError ? { parseError } : {}) };
    if (block.type === "tool_use") return call;
    this.serverCalls.set(call.id, call);
    return { type: "server_tool", call };
  }
}

/** A web search or fetch result as one tool-result text: the title and address of each page, or the error code. */
function serverOutcome(content: unknown): { content: string; is_error?: true } {
  const pages = (Array.isArray(content) ? content : [content]) as Array<Record<string, unknown> | null | undefined>;
  const failed = pages.find((page) => page?.error_code !== undefined);
  if (failed) return { content: asText(failed.error_code), is_error: true };
  return {
    content: pages
      .map((page) => [page?.title ?? (page?.content as Record<string, unknown> | undefined)?.title, page?.url].map(asText).filter(Boolean).join("\n"))
      .filter(Boolean)
      .join("\n\n"),
  };
}

/** The API may leave out either refusal field, or `stop_details` itself. */
export function refusalDetails(details: Partial<RefusalDetails> | null | undefined): RefusalDetails {
  return { category: details?.category ?? null, explanation: details?.explanation ?? null };
}

const asText = (value: unknown): string => (typeof value === "string" ? value : "");
