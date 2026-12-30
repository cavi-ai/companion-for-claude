// Submitted batch runs: prepares one request per note, keeps the batch id and note mapping until the
// results are collected, and applies each result to the note its custom id names.

import type { ActivityKind, ActivityRecoveryAction, ActivityStore } from "../activity/store";
import { fnv1aFingerprint } from "../hashing";
import { errorMessage, isRecord } from "../records";
import type { BatchCapability, BatchEntry } from "./batches";
import { providerFailureMessage } from "./errorHints";
import { completionRequest, type BufferedCompletionInput, type ProviderSelection } from "./router";
import { ProviderError, type Provider } from "./types";

export type BatchJobId = "enrich" | "tag";
export type BatchOptions = Record<string, boolean>;
export type BatchOutcome = { ok: boolean; message: string };
export const BATCH_NOTE_CHANGED = "This note changed after it was submitted. The result was not applied.";

interface BatchNote {
  path: string;
  hash: string;
  /** Includes inputs from outside the note, such as the page read for an empty clip. */
  inputHash?: string;
}

/** The work one batch does for each of its notes. */
export interface BatchJob {
  kind: ActivityKind;
  title(count: number): string;
  /** Offered when a note failed. */
  recovery: ActivityRecoveryAction[];
  /** The note's current text; rejects when it cannot be read. */
  read(path: string): Promise<string>;
  /** The request a note needs, or its outcome when it needs none. */
  prepare(path: string, content: string, options: BatchOptions, selection: ProviderSelection): Promise<{ request: BufferedCompletionInput; inputHash?: string } | { outcome: BatchOutcome }>;
  /** The note already carries this work. */
  finished(content: string, options: BatchOptions): boolean;
  /** Applying asks the user, so it waits until they open the review. */
  needsReview(options: BatchOptions): boolean;
  /** Writes the reply to the note. `selection` is the provider and model that answered. */
  apply(path: string, reply: string, options: BatchOptions, selection: ProviderSelection, content: string, inputHash?: string): Promise<BatchOutcome>;
  /** Called before results are applied; the returned function runs after the last one. */
  begin?(): () => void;
}

/** What data.json keeps for a submitted batch: no credential and no note text. */
export interface BatchRun {
  id: string;
  scope: string;
  model: string;
  job: BatchJobId;
  options: BatchOptions;
  /** By custom id: the note and a fingerprint of the text that was sent. */
  notes: Record<string, BatchNote>;
  /** Set once its results are no longer needed; the record stays until the provider confirmed the delete. */
  closing?: "discard" | "applied";
}

export interface BatchStart {
  /** Notes finished or failed without a batch. */
  handled: Map<string, BatchOutcome>;
  /** Notes in a pending batch. */
  waiting: string[];
  /** Notes left for the caller to run one at a time. */
  rest: string[];
}

export interface BatchRunsDeps {
  jobs: Record<BatchJobId, BatchJob>;
  enabled(): boolean;
  selection(): Promise<ProviderSelection>;
  /** The provider whose batches live in a scope; null when none is configured. */
  providerFor(scope: string): Provider | null;
  activity(): ActivityStore;
  persist(): Promise<void>;
}

const CHECK_EVERY_MS = 60_000;
const ACTIVITY_PREFIX = "utility-batch:";
const CHECK: ActivityRecoveryAction = { id: "check-batch", label: "Check now", kind: "retry" };
const REVIEW: ActivityRecoveryAction = { id: "review-batch", label: "Review results", kind: "open" };
const DISCARD: ActivityRecoveryAction = { id: "discard-batch", label: "Discard batch", kind: "stop" };
const DELETE: ActivityRecoveryAction = { id: "delete-batch", label: "Retry delete", kind: "retry" };
const REMOVE: ActivityRecoveryAction = { id: "remove-batch-record", label: "Remove record", kind: "stop" };

const statusOf = (error: unknown): number | undefined => (error instanceof ProviderError ? error.status : undefined);

/** A failure that a later check can get past. */
function isTransient(error: unknown): boolean {
  const status = statusOf(error);
  return status === undefined || status === 408 || status === 429 || status >= 500;
}

export class BatchRuns {
  private runs: BatchRun[] = [];
  /** Runs that wait for the user: a review, or a batch that could not be read. */
  private readonly parked = new Set<string>();
  private readonly collecting = new Set<string>();
  /** The provider instance that last reported a batch; a later 404 from the same one means the batch is gone. */
  private readonly seenBy = new Map<string, Provider>();
  private readonly failures: Record<BatchJobId, Map<string, string>> = { enrich: new Map(), tag: new Map() };
  private readonly preparing: Record<BatchJobId, Set<string>> = { enrich: new Set(), tag: new Set() };
  private readonly shutdown = new AbortController();
  private timer: number | null = null;

  constructor(private deps: BatchRunsDeps, private readonly submissions = new Set<Promise<void>>()) {}

  private get disposed(): boolean { return this.shutdown.signal.aborted; }

  /** A new instance loads data only after the previous instance has recorded in-flight acceptances. */
  async waitForSubmissions(): Promise<void> {
    await Promise.allSettled(this.submissions);
  }

  enabled(): boolean {
    return this.deps.enabled();
  }

  /** Notes of a job whose results have not been applied yet. */
  waiting(job: BatchJobId): Set<string> {
    return new Set([
      ...this.preparing[job],
      ...this.runs.filter((run) => run.job === job && !run.closing).flatMap((run) => Object.values(run.notes).map(({ path }) => path)),
    ]);
  }

  /** Why the last batch of a job in this session left a note as it was. */
  failure(job: BatchJobId, path: string): string | undefined {
    return this.failures[job].get(path);
  }

  restore(raw: unknown): void {
    this.runs = (Array.isArray(raw) ? raw : []).filter(isBatchRun);
  }

  serializeState(): { utilityBatches: BatchRun[] } {
    return { utilityBatches: this.runs };
  }

  /** Shows the batches of an earlier session and collects the ones that have ended. */
  async resume(): Promise<void> {
    for (const run of this.runs) this.show(run);
    await this.check();
    this.schedule();
  }

  dispose(): void {
    this.shutdown.abort();
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = null;
  }

  /** Submits the notes as a batch when the setting is on and the utility provider offers batches. */
  async start(jobId: BatchJobId, paths: string[], options: BatchOptions = {}): Promise<BatchStart> {
    const handled = new Map<string, BatchOutcome>();
    if (this.disposed) return { handled, waiting: [], rest: [] };
    if (!this.enabled()) return { handled, waiting: [], rest: paths };
    const pending = this.waiting(jobId);
    const waiting = paths.filter((path) => pending.has(path));
    const fresh = [...new Set(paths)].filter((path) => !pending.has(path));
    for (const path of fresh) this.failures[jobId].delete(path);
    if (fresh.length < 2) return { handled, waiting, rest: fresh };
    const reserved = this.preparing[jobId];
    for (const path of fresh) reserved.add(path);
    try {
      return await this.submit(jobId, options, fresh, handled, waiting);
    } finally {
      for (const path of fresh) reserved.delete(path);
    }
  }

  private async submit(jobId: BatchJobId, options: BatchOptions, fresh: string[], handled: BatchStart["handled"], waiting: string[]): Promise<BatchStart> {
    const oneAtATime = (rest: string[]): BatchStart => ({ handled, waiting, rest });
    // Without a usable provider the one-at-a-time run reports the reason for each note.
    const selection = await this.deps.selection().catch(() => null);
    if (this.disposed) return oneAtATime([]);
    const batches = selection?.provider.batches;
    if (!selection || !batches) return oneAtATime(fresh);

    const job = this.deps.jobs[jobId];
    const activity = this.deps.activity();
    const activityId = activity.start({ kind: job.kind, title: `${job.title(fresh.length)}: preparing`, total: fresh.length });
    const entries: BatchEntry[] = [];
    const notes: BatchRun["notes"] = {};
    for (const [index, path] of fresh.entries()) {
      if (this.disposed) return oneAtATime([]);
      activity.update(activityId, { currentItem: path, completed: index });
      try {
        const content = await job.read(path);
        if (this.disposed) return oneAtATime([]);
        const step = await job.prepare(path, content, options, selection);
        if ("outcome" in step) {
          handled.set(path, step.outcome);
          continue;
        }
        const customId = `note-${index + 1}`;
        entries.push({ customId, request: completionRequest(selection.model, step.request) });
        notes[customId] = { path, hash: fnv1aFingerprint(content), ...(step.inputHash !== undefined ? { inputHash: step.inputHash } : {}) };
      } catch (error) {
        handled.set(path, { ok: false, message: errorMessage(error) });
      }
    }
    if (this.disposed) return oneAtATime([]);

    let rest: string[] = [];
    const unsent = new Map(entries.map(({ customId }) => [customId, notes[customId]!.path]));
    if (entries.length < 2) {
      rest = [...unsent.values()];
    } else {
      const submission = batches.submit(entries, async (id, accepted) => {
        const run: BatchRun = {
          id, scope: batches.scope, model: selection.model, job: jobId, options,
          notes: Object.fromEntries(accepted.map(({ customId }) => [customId, notes[customId]!])),
        };
        for (const { customId } of accepted) {
          waiting.push(notes[customId]!.path);
          unsent.delete(customId);
        }
        this.runs.push(run);
        if (!this.disposed) this.show(run);
        await this.deps.persist();
      }, this.shutdown.signal);
      this.submissions.add(submission);
      try {
        await submission;
      } catch (error) {
        const status = statusOf(error);
        if (unsent.size === entries.length && (status === 404 || status === 405)) rest = [...unsent.values()];
        else {
          const message = providerFailureMessage(errorMessage(error), selection.provider.id, selection.endpoint);
          for (const path of unsent.values()) handled.set(path, { ok: false, message });
        }
      } finally {
        this.submissions.delete(submission);
      }
    }
    if (this.disposed) return oneAtATime([]);
    for (const [path, { ok, message }] of handled) if (!ok) this.failures[jobId].set(path, message);
    this.reportHandled(activityId, job, handled);
    this.schedule();
    return { handled, waiting, rest };
  }

  /** Collects every batch that has ended. */
  async check(): Promise<void> {
    for (const run of [...this.runs]) {
      if (!this.parked.has(run.id)) await this.collect(run);
    }
  }

  /** Runs a batch activity's action; false when the action is not a batch's own. */
  async recover(activityId: string, actionId: string): Promise<boolean> {
    if (this.disposed) return false;
    const run = this.runs.find(({ id }) => activityId === ACTIVITY_PREFIX + id);
    if (!run || ![CHECK.id, REVIEW.id, DISCARD.id, DELETE.id, REMOVE.id].includes(actionId)) return false;
    if (actionId === REMOVE.id) {
      if (this.parked.has(run.id)) await this.drop(run);
      return true;
    }
    if (actionId === DISCARD.id && !run.closing) {
      run.closing = "discard";
      await this.deps.persist();
    }
    this.parked.delete(run.id);
    await this.collect(run, actionId === REVIEW.id);
    this.schedule();
    return true;
  }

  private async collect(run: BatchRun, reviewing = false): Promise<void> {
    if (this.disposed || this.collecting.has(run.id)) return;
    this.collecting.add(run.id);
    try {
      const provider = this.deps.providerFor(run.scope);
      const batches = provider?.batches;
      if (!provider || !batches) {
        if (run.closing) this.park(run, `Set up the credential for ${run.scope} again to delete this batch there.`, this.closingRecovery(run));
        else this.park(run, `Set up the credential for ${run.scope} again to collect these results.`, [CHECK, DISCARD]);
        return;
      }
      if (run.closing) {
        await this.close(run, provider, batches);
        return;
      }
      const job = this.deps.jobs[run.job];
      let results: Map<string, { text: string } | { error: string }>;
      let listed = false;
      try {
        const status = await batches.status(run.id);
        this.seenBy.set(run.id, provider);
        listed = true;
        if (this.isDiscarded(run)) {
          await this.close(run, provider, batches);
          return;
        }
        if (status !== "ended") {
          this.show(run);
          return;
        }
        if (job.needsReview(run.options) && !reviewing) {
          this.park(run, "The results are ready to review.", [REVIEW, DISCARD]);
          return;
        }
        results = new Map((await batches.results(run.id)).map((result) => [result.customId, result]));
      } catch (error) {
        if (statusOf(error) === 404 && !listed) {
          this.parkUnlisted(run, [CHECK, REMOVE]);
          return;
        }
        const message = statusOf(error) === 404
          ? `${run.scope} no longer keeps the results of this batch.`
          : providerFailureMessage(errorMessage(error), provider.id, run.scope);
        if (isTransient(error)) this.show(run, `Couldn't check the batch; trying again. ${message}`);
        else this.park(run, message, [CHECK, DISCARD]);
        return;
      }
      if (!this.isDiscarded(run) && !(await this.apply(run, job, results, { provider, model: run.model, endpoint: run.scope }))) return;
      await this.close(run, provider, batches);
    } finally {
      this.collecting.delete(run.id);
    }
  }

  /** A discard can arrive while a check of the same batch is waiting on the provider. */
  private isDiscarded(run: BatchRun): boolean {
    return run.closing === "discard";
  }

  /** Deletes a batch at the provider, canceling it first while it is processing, and then drops its record. */
  private async close(run: BatchRun, provider: Provider, batches: BatchCapability): Promise<void> {
    if (this.disposed) return;
    const activity = this.deps.activity();
    const activityId = this.show(run, "Deleting the batch at the provider", []);
    let canceling = false;
    try {
      const status = await batches.status(run.id);
      if (this.disposed) return;
      this.seenBy.set(run.id, provider);
      if (status !== "ended") {
        canceling = true;
        if (status === "processing") await batches.cancel(run.id);
        this.show(run, "Stopping the batch. It is deleted at the provider once it has ended.");
        return;
      }
      await batches.delete(run.id);
    } catch (error) {
      if (statusOf(error) === 404 && this.seenBy.get(run.id) !== provider) {
        const [retry, ...rest] = this.closingRecovery(run);
        this.parkUnlisted(run, [retry!, REMOVE, ...rest]);
        return;
      }
      if (statusOf(error) !== 404) {
        const message = `Couldn't delete the batch at the provider. ${providerFailureMessage(errorMessage(error), provider.id, run.scope)}`;
        // A cancel can lose the race against the batch ending, so the next check looks again.
        if (canceling || isTransient(error)) activity.fail(activityId, { currentItem: message, recovery: this.closingRecovery(run) });
        else this.park(run, message, this.closingRecovery(run));
        return;
      }
    }
    // A new instance can reconcile an in-flight delete when it checks the batch.
    if (this.disposed) return;
    await this.drop(run);
  }

  /** Removes the record and leaves its activity with what happened to the notes, if they were handled. */
  private async drop(run: BatchRun): Promise<void> {
    const activity = this.deps.activity();
    const activityId = ACTIVITY_PREFIX + run.id;
    await this.remove(run);
    if (run.closing !== "applied") {
      activity.dismiss(activityId);
      return;
    }
    const failed = activity.snapshot().records.find(({ id }) => id === activityId)?.failed ?? 0;
    if (failed > 0) activity.fail(activityId, { currentItem: "", recovery: this.deps.jobs[run.job].recovery });
    else activity.finish(activityId, { currentItem: "", recovery: [] });
  }

  /** A failed delete is retried next to the actions for the notes that failed. */
  private closingRecovery(run: BatchRun): ActivityRecoveryAction[] {
    const failed = this.deps.activity().snapshot().records.find(({ id }) => id === ACTIVITY_PREFIX + run.id)?.failed ?? 0;
    return run.closing === "applied" && failed > 0 ? [DELETE, ...this.deps.jobs[run.job].recovery] : [DELETE];
  }

  /** Handles every note of an ended batch; false when Companion unloaded first. */
  private async apply(run: BatchRun, job: BatchJob, results: Map<string, { text: string } | { error: string }>, selection: ProviderSelection): Promise<boolean> {
    const activity = this.deps.activity();
    const activityId = this.show(run, "Applying results", []);
    const end = job.begin?.();
    let completed = 0;
    let failed = 0;
    try {
      for (const [customId, note] of Object.entries(run.notes)) {
        if (this.disposed) return false;
        activity.update(activityId, { currentItem: note.path });
        const outcome = await this.applyOne(run, job, note, results.get(customId), selection);
        if (this.disposed) return false;
        completed++;
        if (!outcome.ok) {
          failed++;
          this.failures[run.job].set(note.path, outcome.message);
        }
        activity.update(activityId, {
          completed, failed, succeeded: completed - failed,
          details: [{ key: note.path, label: note.path, message: outcome.message, state: outcome.ok ? "success" : "error" }],
        });
      }
    } finally {
      end?.();
    }
    run.closing = "applied";
    await this.deps.persist();
    return true;
  }

  private async applyOne(run: BatchRun, job: BatchJob, note: BatchNote, result: { text: string } | { error: string } | undefined, selection: ProviderSelection): Promise<BatchOutcome> {
    try {
      const content = await job.read(note.path);
      this.shutdown.signal.throwIfAborted();
      if (job.finished(content, run.options)) return { ok: true, message: "Already done" };
      if (!result) return { ok: false, message: "The batch returned no result for this note." };
      if ("error" in result) return { ok: false, message: result.error };
      if (fnv1aFingerprint(content) !== note.hash) return { ok: false, message: BATCH_NOTE_CHANGED };
      return await job.apply(note.path, result.text, run.options, selection, content, note.inputHash);
    } catch (error) {
      return { ok: false, message: errorMessage(error) };
    }
  }

  private reportHandled(activityId: string, job: BatchJob, handled: Map<string, BatchOutcome>): void {
    const activity = this.deps.activity();
    if (handled.size === 0) {
      activity.dismiss(activityId);
      return;
    }
    const failed = [...handled.values()].filter(({ ok }) => !ok).length;
    const update = {
      title: job.title(handled.size), total: handled.size, completed: handled.size, failed, succeeded: handled.size - failed,
      details: [...handled].map(([path, { ok, message }]) => ({ key: path, label: path, message, state: ok ? "success" as const : "error" as const })),
    };
    if (failed > 0) activity.fail(activityId, { ...update, recovery: job.recovery });
    else activity.finish(activityId, update);
  }

  /** The run's activity as in progress, started again if it was dismissed. */
  private show(run: BatchRun, currentItem = "Waiting for batch results", recovery = run.closing ? [CHECK] : [CHECK, DISCARD]): string {
    const activity = this.deps.activity();
    const id = ACTIVITY_PREFIX + run.id;
    if (!activity.snapshot().records.some((record) => record.id === id)) {
      const total = Object.keys(run.notes).length;
      const job = this.deps.jobs[run.job];
      activity.start({ id, kind: job.kind, title: job.title(total), total });
    }
    activity.update(id, { state: "running", currentItem, recovery });
    return id;
  }

  private park(run: BatchRun, message: string, recovery: ActivityRecoveryAction[]): void {
    this.parked.add(run.id);
    this.deps.activity().fail(this.show(run, message), { recovery });
  }

  /** The provider answered 404: the batch may be gone, or belong to another credential, so only the user drops the record. */
  private parkUnlisted(run: BatchRun, recovery: ActivityRecoveryAction[]): void {
    this.park(run, `${run.scope} does not list this batch under the current credential. Removing the record deletes nothing at the provider.`, recovery);
  }

  private async remove(run: BatchRun): Promise<void> {
    this.runs = this.runs.filter((entry) => entry !== run);
    this.parked.delete(run.id);
    this.seenBy.delete(run.id);
    await this.deps.persist();
  }

  private schedule(): void {
    if (this.disposed || this.timer !== null || !this.runs.some(({ id }) => !this.parked.has(id))) return;
    this.timer = window.setTimeout(() => {
      this.timer = null;
      void this.check()
        .catch((error: unknown) => console.warn("[companion] batch check failed", error))
        .finally(() => this.schedule());
    }, CHECK_EVERY_MS);
  }
}

function isBatchRun(raw: unknown): raw is BatchRun {
  return isRecord(raw)
    && typeof raw.id === "string" && typeof raw.scope === "string" && typeof raw.model === "string"
    && (raw.job === "enrich" || raw.job === "tag")
    && (raw.closing === undefined || raw.closing === "discard" || raw.closing === "applied")
    && isRecord(raw.options) && Object.values(raw.options).every((value) => typeof value === "boolean")
    && isRecord(raw.notes) && Object.values(raw.notes).every((note) => isRecord(note) && typeof note.path === "string" && typeof note.hash === "string"
      && (note.inputHash === undefined || typeof note.inputHash === "string"));
}
