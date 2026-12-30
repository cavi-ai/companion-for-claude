// Provider-neutral batches: many completion requests submitted together, answered later and matched by custom id.

import type { CompletionRequest } from "./types";

export interface BatchEntry {
  /** Unique within the submission; the result carries it back. */
  customId: string;
  request: CompletionRequest;
}

/** Results can be read, and the batch deleted, once it has ended. */
export type BatchStatus = "processing" | "canceling" | "ended";

/** The reply to one request, or why it has none. */
export type BatchResult = { customId: string } & ({ text: string } | { error: string });

/** Offered by a provider that answers requests in batches and can cancel and delete them. */
export interface BatchCapability {
  /** Names the endpoint without a credential; a batch is read back from the scope that accepted it. */
  readonly scope: string;
  /** Submits every entry in as many batches as the provider's size limits need, reporting each accepted batch. */
  submit(entries: readonly BatchEntry[], accepted: (batchId: string, entries: readonly BatchEntry[]) => Promise<void>, signal?: AbortSignal): Promise<void>;
  status(batchId: string): Promise<BatchStatus>;
  /** In any order; an entry the provider returned nothing for is absent. */
  results(batchId: string): Promise<BatchResult[]>;
  /** Stops a processing batch; it still has to end before it can be deleted. */
  cancel(batchId: string): Promise<void>;
  /** Removes an ended batch with its requests and results; resolves once the provider confirmed it. */
  delete(batchId: string): Promise<void>;
}
