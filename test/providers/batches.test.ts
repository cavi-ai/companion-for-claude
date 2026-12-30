import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { requestUrlMock } = vi.hoisted(() => ({ requestUrlMock: vi.fn() }));
vi.mock("obsidian", async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), requestUrl: requestUrlMock }));

import { ActivityStore } from "../../src/activity/store";
import { BatchRuns, type BatchJob, type BatchOutcome } from "../../src/providers/batchRuns";
import { ProviderRouter } from "../../src/providers/router";
import { DEFAULT_SETTINGS, type PluginSettings } from "../../src/types";
import { errored, MessageBatchesServer, succeeded, type SubmittedRequest } from "../fakes/messageBatches";

const PATHS = ["Clippings/A.md", "Clippings/B.md", "Clippings/C.md"];
const KEY = "sk-ant-api-secret";

function rig(settings: Partial<PluginSettings> = {}, review = false) {
  const server = new MessageBatchesServer();
  requestUrlMock.mockImplementation(server.handle);
  const live: PluginSettings = { ...DEFAULT_SETTINGS, apiKey: KEY, model: "chat-model", utilityModel: "small-model", utilityBatchRuns: true, ...settings };
  const notes = new Map(PATHS.map((path) => [path, `Body of ${path}`]));
  const applied: Array<[string, string]> = [];
  const activity = new ActivityStore({ successRetentionMs: 60_000 });
  let saved: unknown;
  const job: BatchJob = {
    kind: "source-enrichment",
    title: (count) => `Enriching ${count}`,
    recovery: [{ id: "review-inbox-failures", label: "Review failed notes", kind: "retry" }],
    read: async (path) => {
      const content = notes.get(path);
      if (content === undefined) throw new Error("Note not found");
      return content;
    },
    prepare: async (path, content) => ({ request: { system: "Extract.", user: `${path}: ${content}` } }),
    finished: (content) => content.startsWith("done"),
    needsReview: () => review,
    apply: async (path, reply): Promise<BatchOutcome> => {
      applied.push([path, reply]);
      return { ok: true, message: "Enriched" };
    },
  };
  const build = (): BatchRuns => {
    const router = new ProviderRouter(live, async () => router.resolve("utility"));
    const runs = new BatchRuns({
      jobs: { enrich: job, tag: job },
      enabled: () => live.utilityBatchRuns,
      selection: () => router.utilitySelection(),
      providerFor: (scope) => router.batchProvider(scope),
      activity: () => activity,
      persist: async () => { saved = JSON.parse(JSON.stringify(runs.serializeState())); },
    });
    return runs;
  };
  const record = (id = "utility-batch:msgbatch_1") => activity.snapshot().records.find((entry) => entry.id === id);
  return { server, live, notes, applied, activity, build, record, saved: () => saved as { utilityBatches: unknown[] } };
}

const answerFor = (request: SubmittedRequest): string => {
  const text = JSON.stringify(request.params.messages);
  return `reply for ${PATHS.find((path) => text.includes(path))}`;
};

beforeEach(() => { vi.useFakeTimers(); requestUrlMock.mockReset(); });
afterEach(() => vi.useRealTimers());

describe("batch runs on the Message Batches endpoints", () => {
  it("submits three utility requests as one batch and maps each result back to its note", async () => {
    const r = rig();
    const runs = r.build();
    const started = await runs.start("enrich", PATHS);
    expect(started).toEqual({ handled: new Map(), waiting: PATHS, rest: [] });
    expect(r.server.calls.map(({ method, url }) => [method, url])).toEqual([["POST", "https://api.anthropic.com/v1/messages/batches"]]);
    const requests = r.server.batches.get("msgbatch_1")!;
    expect(new Set(requests.map((request) => request.custom_id)).size).toBe(3);
    for (const { custom_id, params } of requests) {
      expect(custom_id).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
      expect(params.model).toBe("small-model");
      expect(params).not.toHaveProperty("stream");
    }
    expect(r.server.calls[0]!.headers["x-api-key"]).toBe(KEY);

    await runs.check();
    expect(r.applied).toEqual([]);
    expect(r.record()?.state).toBe("running");

    r.server.finish("msgbatch_1", (request) => succeeded(answerFor(request)));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(r.applied).toEqual(PATHS.map((path) => [path, `reply for ${path}`]));
    expect(r.record()).toMatchObject({ state: "succeeded", completed: 3, succeeded: 3, failed: 0 });
    expect(r.saved().utilityBatches).toEqual([]);
    expect(r.server.batches.size).toBe(0);
    runs.dispose();
  });

  it("discards a processing batch by canceling it and deleting it at the provider once it has ended", async () => {
    const r = rig();
    const runs = r.build();
    await runs.start("enrich", PATHS);
    expect(r.record()!.recovery.map(({ id }) => id)).toContain("discard-batch");
    await runs.recover("utility-batch:msgbatch_1", "discard-batch");
    expect(r.server.calls.at(-1)).toMatchObject({ method: "POST", url: "https://api.anthropic.com/v1/messages/batches/msgbatch_1/cancel" });
    expect(r.server.batches.has("msgbatch_1")).toBe(true);
    expect(r.saved().utilityBatches).toMatchObject([{ id: "msgbatch_1", closing: "discard" }]);
    expect([...runs.waiting("enrich")]).toEqual([]);
    runs.dispose();

    const restarted = r.build();
    restarted.restore(r.saved().utilityBatches);
    await restarted.resume();
    expect(r.server.calls.filter(({ url }) => url.endsWith("/cancel"))).toHaveLength(1);
    r.server.finish("msgbatch_1", (request) => succeeded(answerFor(request)));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(r.server.batches.size).toBe(0);
    expect(r.saved().utilityBatches).toEqual([]);
    expect(r.record()).toBeUndefined();
    expect(r.applied).toEqual([]);
    restarted.dispose();
  });

  it("deletes an ended batch at once when it is discarded", async () => {
    const r = rig({}, true);
    const runs = r.build();
    await runs.start("tag", PATHS);
    r.server.finish("msgbatch_1", (request) => succeeded(answerFor(request)));
    await runs.check();
    await runs.recover("utility-batch:msgbatch_1", "discard-batch");
    expect(r.server.batches.size).toBe(0);
    expect(r.saved().utilityBatches).toEqual([]);
    expect(r.applied).toEqual([]);
    runs.dispose();
  });

  it("keeps the record of an applied batch while its delete fails, and offers a retry", async () => {
    const r = rig();
    const runs = r.build();
    await runs.start("enrich", PATHS);
    r.server.finish("msgbatch_1", (request) => JSON.stringify(request.params.messages).includes("A.md") ? errored("Bad request") : succeeded(answerFor(request)));
    r.server.failDeleteWith = 403;
    await runs.check();
    expect(r.applied).toHaveLength(2);
    expect(r.saved().utilityBatches).toMatchObject([{ id: "msgbatch_1", closing: "applied" }]);
    expect(r.record()).toMatchObject({ state: "needs-attention", failed: 1, succeeded: 2 });
    expect(r.record()!.recovery.map(({ id }) => id)).toEqual(["delete-batch", "review-inbox-failures"]);

    r.server.failDeleteWith = null;
    await runs.recover("utility-batch:msgbatch_1", "delete-batch");
    expect(r.applied).toHaveLength(2);
    expect(r.server.batches.size).toBe(0);
    expect(r.saved().utilityBatches).toEqual([]);
    expect(r.record()).toMatchObject({ state: "needs-attention", failed: 1, succeeded: 2 });
    expect(r.record()!.recovery.map(({ id }) => id)).toEqual(["review-inbox-failures"]);
    runs.dispose();
  });

  it.each([
    ["discarded", "discard-batch", ["delete-batch", "remove-batch-record"]],
    ["checked", "check-batch", ["check-batch", "remove-batch-record"]],
  ])("keeps the record of a batch the provider no longer lists when it is %s, until its removal is chosen", async (_name, action, offered) => {
    const r = rig();
    const first = r.build();
    await first.start("enrich", PATHS);
    first.dispose();
    r.server.batches.delete("msgbatch_1");
    const runs = r.build();
    runs.restore(r.saved().utilityBatches);

    await runs.recover("utility-batch:msgbatch_1", action);
    expect(r.saved().utilityBatches).toHaveLength(1);
    expect(r.record()).toMatchObject({ state: "needs-attention", currentItem: expect.stringContaining("does not list this batch under the current credential") });
    expect(r.record()!.recovery.map(({ id }) => id)).toEqual(offered);

    await runs.recover("utility-batch:msgbatch_1", offered[0]!);
    expect(r.saved().utilityBatches).toHaveLength(1);
    expect(await runs.recover("utility-batch:msgbatch_1", "remove-batch-record")).toBe(true);
    expect(r.saved().utilityBatches).toEqual([]);
    expect(r.record()).toBeUndefined();
    expect(r.applied).toEqual([]);
    runs.dispose();
  });

  it("does not apply results that arrive while the batch is being discarded", async () => {
    const r = rig();
    const runs = r.build();
    await runs.start("enrich", PATHS);
    r.server.finish("msgbatch_1", (request) => succeeded(answerFor(request)));
    const checking = runs.check();
    await runs.recover("utility-batch:msgbatch_1", "discard-batch");
    await checking;
    expect(r.applied).toEqual([]);
    expect(r.server.batches.size).toBe(0);
    runs.dispose();
  });

  it("collects after a restart from a record without the credential or note text", async () => {
    const r = rig();
    const first = r.build();
    await first.start("enrich", PATHS);
    first.dispose();
    const stored = JSON.stringify(r.saved());
    expect(stored).toContain("msgbatch_1");
    expect(stored).not.toContain(KEY);
    expect(stored).not.toContain("Body of");

    r.live.utilityBackend = "ollama";
    const second = r.build();
    second.restore(r.saved().utilityBatches);
    expect([...second.waiting("enrich")]).toEqual(PATHS);
    r.server.finish("msgbatch_1", (request) => succeeded(answerFor(request)));
    await second.check();
    expect(r.applied).toHaveLength(3);
    second.dispose();
  });

  it("reports failed, expired, missing and changed entries for their notes and applies none of them", async () => {
    const r = rig();
    r.notes.set("Clippings/D.md", "Body D");
    const runs = r.build();
    await runs.start("enrich", [...PATHS, "Clippings/D.md"]);
    r.notes.set("Clippings/D.md", "Edited");
    r.server.finish("msgbatch_1", (request) => {
      const text = JSON.stringify(request.params.messages);
      if (text.includes("A.md")) return errored("Bad request");
      if (text.includes("B.md")) return { type: "expired" };
      return text.includes("C.md") ? null : succeeded("late");
    });
    await runs.check();
    expect(r.applied).toEqual([]);
    const record = r.record()!;
    expect(record).toMatchObject({ state: "needs-attention", failed: 4, succeeded: 0 });
    expect(record.details.map(({ key }) => key)).toEqual([...PATHS, "Clippings/D.md"]);
    expect(record.details[0]!.message).toContain("Bad request");
    expect(record.details[1]!.message).toContain("expired");
    expect(record.details[3]!.message).toContain("changed");
    expect(record.recovery.map(({ id }) => id)).toContain("review-inbox-failures");
    runs.dispose();
  });

  it("counts a note finished before an interrupted collection as done", async () => {
    const r = rig();
    const runs = r.build();
    await runs.start("enrich", PATHS);
    r.notes.set(PATHS[0]!, "done already");
    r.server.finish("msgbatch_1", (request) => succeeded(answerFor(request)));
    await runs.check();
    expect(r.applied.map(([path]) => path)).toEqual(PATHS.slice(1));
    expect(r.record()).toMatchObject({ state: "succeeded", succeeded: 3 });
    runs.dispose();
  });

  it("does not submit a note again while its batch is pending", async () => {
    const r = rig();
    const runs = r.build();
    await runs.start("enrich", PATHS);
    expect(await runs.start("enrich", PATHS)).toEqual({ handled: new Map(), waiting: PATHS, rest: [] });
    expect(r.server.batches.size).toBe(1);
    runs.dispose();
  });

  it("reserves overlapping notes before the first Create response", async () => {
    const r = rig();
    const runs = r.build();
    let markStarted!: () => void;
    let respond!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const response = new Promise<void>((resolve) => { respond = resolve; });
    requestUrlMock.mockImplementationOnce(async (request: Parameters<typeof r.server.handle>[0]) => {
      markStarted();
      await response;
      return r.server.handle(request);
    });
    const first = runs.start("tag", PATHS.slice(0, 2));
    await started;
    const second = await runs.start("tag", PATHS.slice(1));
    respond();
    expect((await first).waiting).toEqual(PATHS.slice(0, 2));
    expect(second).toEqual({ handled: new Map(), waiting: [PATHS[1]], rest: [PATHS[2]] });
    expect(r.server.batches.size).toBe(1);
    runs.dispose();
  });

  it.each<[string, Partial<PluginSettings>]>([
    ["the setting is off", { utilityBatchRuns: false }],
    ["the provider has no batches", { utilityBackend: "ollama", ollamaModel: "local" }],
    ["the credential is a subscription token", { authMode: "oauthToken", oauthToken: "sk-ant-oat-x" }],
  ])("leaves every note to run one at a time when %s", async (_name, settings) => {
    const r = rig(settings);
    const runs = r.build();
    expect(await runs.start("enrich", PATHS)).toEqual({ handled: new Map(), waiting: [], rest: PATHS });
    expect(r.server.calls).toEqual([]);
    expect(r.activity.snapshot().records).toEqual([]);
    runs.dispose();
  });

  it("runs one at a time when the endpoint does not serve batches, and reports any other refusal", async () => {
    const r = rig();
    const runs = r.build();
    r.server.failWith = 404;
    expect(await runs.start("enrich", PATHS)).toMatchObject({ waiting: [], rest: PATHS });
    r.server.failWith = 400;
    const refused = await runs.start("enrich", PATHS);
    expect(refused).toMatchObject({ waiting: [], rest: [] });
    expect(refused.handled.get(PATHS[0]!)).toEqual({ ok: false, message: expect.stringContaining("Status 400") });
    expect(r.activity.snapshot().records).toEqual([expect.objectContaining({ state: "needs-attention", failed: 3 })]);
    runs.dispose();
  });

  it("keeps checking through a server error, and keeps a batch it cannot find until the provider confirms its delete", async () => {
    const r = rig();
    const runs = r.build();
    await runs.start("enrich", PATHS);
    r.server.failWith = 529;
    await runs.check();
    expect(r.record()?.state).toBe("running");
    r.server.failWith = 404;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(r.record()).toMatchObject({ state: "needs-attention" });
    expect(r.record()!.recovery.map(({ id }) => id)).toEqual(["check-batch", "remove-batch-record"]);
    expect(r.saved().utilityBatches).toHaveLength(1);

    expect(await runs.recover("utility-batch:msgbatch_1", "discard-batch")).toBe(true);
    expect(r.saved().utilityBatches).toHaveLength(1);
    expect(r.record()!.recovery.map(({ id }) => id)).toEqual(["delete-batch", "remove-batch-record"]);

    r.server.failWith = null;
    r.server.finish("msgbatch_1", () => null);
    await runs.recover("utility-batch:msgbatch_1", "delete-batch");
    expect(r.server.batches.size).toBe(0);
    expect(r.saved().utilityBatches).toEqual([]);
    expect(r.record()).toBeUndefined();
    runs.dispose();
  });

  it("holds results that need a review until the review is opened", async () => {
    const r = rig({}, true);
    const runs = r.build();
    await runs.start("tag", PATHS);
    r.server.finish("msgbatch_1", (request) => succeeded(answerFor(request)));
    await runs.check();
    expect(r.applied).toEqual([]);
    expect(r.record()!.recovery.map(({ id }) => id)).toEqual(["review-batch", "discard-batch"]);
    await runs.recover("utility-batch:msgbatch_1", "review-batch");
    expect(r.applied).toHaveLength(3);
    expect(r.server.batches.size).toBe(0);
    runs.dispose();
  });
});
