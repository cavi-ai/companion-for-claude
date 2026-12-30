// The Message Batches endpoints behind the batch capability.
// Guide: https://platform.claude.com/docs/en/build-with-claude/batch-processing
// Create: https://platform.claude.com/docs/en/api/messages/batches/create
// Retrieve: https://platform.claude.com/docs/en/api/messages/batches/retrieve
// Results: https://platform.claude.com/docs/en/api/messages/batches/results
// Cancel: https://platform.claude.com/docs/en/api/messages/batches/cancel
// Delete: https://platform.claude.com/docs/en/api/messages/batches/delete

import type { BatchCapability, BatchEntry, BatchResult, BatchStatus } from "./batches";
import type { CompletionRequest } from "./types";

/** A batch holds at most this many requests and bytes, whichever is reached first. */
const MAX_REQUESTS = 100_000;
const MAX_BYTES = 256_000_000;

/** One element of the create body's `requests`; `custom_id` matches ^[a-zA-Z0-9_-]{1,64}$. */
interface WireRequest {
  custom_id: string;
  params: Record<string, unknown>;
}

/**
 * The fields read from a Message Batch, which retrieve and cancel both return. A batch ends within
 * 24 hours; requests not sent by then expire. A canceled batch is `canceling` until its running requests finish.
 */
interface WireBatch {
  id: string;
  processing_status: "in_progress" | "canceling" | "ended";
}

/** The reply to a delete, which is accepted only for a batch that has ended. */
interface WireDeletedBatch {
  type: "message_batch_deleted";
  message_batch_id: string;
}

const STATUS: Record<WireBatch["processing_status"], BatchStatus> = { in_progress: "processing", canceling: "canceling", ended: "ended" };

/** One line of the results file, which is kept for 29 days after the batch was created. */
interface WireResult {
  custom_id: string;
  result:
    | { type: "succeeded"; message: unknown }
    | { type: "errored"; error: { type: "error"; error: { type: string; message: string } } }
    | { type: "canceled" }
    | { type: "expired" };
}

export interface AnthropicBatchIo {
  scope: string;
  /** Sends one request with the provider's credential; rejects with the API's error. */
  send(method: "GET" | "POST" | "DELETE", path: string, body?: string): Promise<string>;
  /** The Messages API parameters of a request, without `stream`. */
  params(request: CompletionRequest): Promise<Record<string, unknown>>;
  /** The text of a finished message; throws when the model declined. */
  replyText(message: unknown): string;
}

export function anthropicBatches(io: AnthropicBatchIo): BatchCapability {
  const batchPath = (id: string): string => `/v1/messages/batches/${encodeURIComponent(id)}`;
  return {
    scope: io.scope,
    submit: async (entries, accepted, signal) => {
      for (const { group, body } of await createBodies(entries, io)) {
        // A request already sent must still report its accepted ID after unload.
        signal?.throwIfAborted();
        const batch = JSON.parse(await io.send("POST", "/v1/messages/batches", body)) as WireBatch;
        await accepted(batch.id, group);
      }
    },
    status: async (id) => STATUS[(JSON.parse(await io.send("GET", batchPath(id))) as WireBatch).processing_status],
    cancel: async (id) => {
      await io.send("POST", `${batchPath(id)}/cancel`);
    },
    delete: async (id) => {
      const reply = JSON.parse(await io.send("DELETE", batchPath(id))) as WireDeletedBatch;
      if (reply.type !== "message_batch_deleted" || reply.message_batch_id !== id) throw new Error("The provider did not confirm that the batch was deleted.");
    },
    results: async (id) => (await io.send("GET", `${batchPath(id)}/results`))
      .split("\n")
      .flatMap((line) => {
        const result = parseLine(line);
        return result ? [readResult(result, io)] : [];
      }),
  };
}

async function createBodies(entries: readonly BatchEntry[], io: AnthropicBatchIo): Promise<Array<{ group: BatchEntry[]; body: string }>> {
  const encoder = new TextEncoder();
  const bodies: Array<{ group: BatchEntry[]; requests: string[]; bytes: number }> = [];
  for (const entry of entries) {
    const wire: WireRequest = { custom_id: entry.customId, params: await io.params(entry.request) };
    const request = JSON.stringify(wire);
    const bytes = encoder.encode(request).length + 1;
    let open = bodies.at(-1);
    if (!open || open.group.length >= MAX_REQUESTS || open.bytes + bytes > MAX_BYTES) {
      open = { group: [], requests: [], bytes: encoder.encode('{"requests":[]}').length };
      bodies.push(open);
    }
    open.group.push(entry);
    open.requests.push(request);
    open.bytes += bytes;
  }
  return bodies.map(({ group, requests }) => ({ group, body: `{"requests":[${requests.join(",")}]}` }));
}

/** Null for a blank or unreadable line, whose request then has no result. */
function parseLine(line: string): WireResult | null {
  if (!line.trim()) return null;
  try {
    return JSON.parse(line) as WireResult;
  } catch (error) {
    console.warn("[companion] unreadable batch result", error);
    return null;
  }
}

function readResult({ custom_id: customId, result }: WireResult, io: AnthropicBatchIo): BatchResult {
  if (result.type === "errored") return { customId, error: result.error.error.message };
  if (result.type === "expired") return { customId, error: "The request expired before the model could answer it." };
  if (result.type === "canceled") return { customId, error: "The batch was canceled before this request was sent." };
  try {
    return { customId, text: io.replyText(result.message) };
  } catch (error) {
    return { customId, error: error instanceof Error ? error.message : String(error) };
  }
}
