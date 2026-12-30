import type { RequestUrlParam } from "obsidian";

export interface SubmittedRequest {
  custom_id: string;
  params: { model: string; max_tokens: number; messages: unknown[] } & Record<string, unknown>;
}

const EMPTY = { processing: 0, succeeded: 0, errored: 0, canceled: 0, expired: 0 };

/** One result line of a batch: https://platform.claude.com/docs/en/api/messages/batches/results */
export function succeeded(text: string, stopReason = "end_turn"): object {
  return { type: "succeeded", message: { id: "msg_1", type: "message", role: "assistant", content: [{ type: "text", text }], stop_reason: stopReason } };
}

export function errored(message: string): object {
  return { type: "errored", error: { type: "error", error: { type: "invalid_request_error", message } } };
}

/** The Message Batches endpoints over HTTP: a batch stays in progress until `finish`, and results come back in reverse order. */
export class MessageBatchesServer {
  readonly calls: Array<{ method: string; url: string; headers: Record<string, string> }> = [];
  readonly batches = new Map<string, SubmittedRequest[]>();
  private readonly ended = new Map<string, (request: SubmittedRequest) => object | null>();
  private readonly canceling = new Set<string>();
  private created = 0;
  /** The status every request is answered with instead, while set. */
  failWith: number | null = null;
  /** The status a delete is answered with instead, while set. */
  failDeleteWith: number | null = null;

  finish(id: string, answer: (request: SubmittedRequest) => object | null): void {
    this.ended.set(id, answer);
  }

  readonly handle = async (request: RequestUrlParam | string): Promise<{ status: number; text: string; json: unknown }> => {
    if (typeof request === "string") throw new Error("Expected request options");
    const method = request.method ?? "GET";
    this.calls.push({ method, url: request.url, headers: request.headers ?? {} });
    const path = new URL(request.url).pathname;
    if (!path.startsWith("/v1/messages/batches")) return reply(404, { type: "error", error: { type: "not_found_error", message: "Not found" } });
    if (this.failWith !== null) return reply(this.failWith, { type: "error", error: { type: "api_error", message: `Status ${this.failWith}` } });
    const canceled = /batches\/([^/]+)\/cancel$/.exec(path)?.[1];
    if (method === "POST" && canceled === undefined) {
      const id = `msgbatch_${++this.created}`;
      this.batches.set(id, (JSON.parse(String(request.body)) as { requests: SubmittedRequest[] }).requests);
      return reply(200, this.batch(id));
    }
    const [, id = "", results] = /batches\/([^/]+?)(\/results)?(?:\/cancel)?$/.exec(path) ?? [];
    const requests = this.batches.get(id);
    if (!requests) return reply(404, { type: "error", error: { type: "not_found_error", message: "Not found" } });
    if (canceled !== undefined) {
      if (this.ended.has(id)) return invalid("The batch has already ended.");
      this.canceling.add(id);
      return reply(200, this.batch(id));
    }
    if (method === "DELETE") {
      if (this.failDeleteWith !== null) return reply(this.failDeleteWith, { type: "error", error: { type: "api_error", message: `Status ${this.failDeleteWith}` } });
      if (!this.ended.has(id)) return invalid("The batch is still processing.");
      this.batches.delete(id);
      return reply(200, { type: "message_batch_deleted", message_batch_id: id, id });
    }
    if (!results) return reply(200, this.batch(id));
    const lines = [...requests].reverse().flatMap((entry) => {
      const result = this.ended.get(id)?.(entry) ?? null;
      return result ? [JSON.stringify({ custom_id: entry.custom_id, result })] : [];
    });
    return { status: 200, text: `${lines.join("\n")}\n`, json: null };
  };

  private batch(id: string): object {
    const total = this.batches.get(id)!.length;
    const ended = this.ended.has(id);
    return {
      id,
      type: "message_batch",
      processing_status: ended ? "ended" : this.canceling.has(id) ? "canceling" : "in_progress",
      request_counts: ended ? { ...EMPTY, succeeded: total } : { ...EMPTY, processing: total },
      results_url: ended ? `https://api.anthropic.com/v1/messages/batches/${id}/results` : null,
    };
  }
}

function invalid(message: string): { status: number; text: string; json: unknown } {
  return reply(400, { type: "error", error: { type: "invalid_request_error", message } });
}

function reply(status: number, body: object): { status: number; text: string; json: unknown } {
  return { status, text: JSON.stringify(body), json: body };
}
