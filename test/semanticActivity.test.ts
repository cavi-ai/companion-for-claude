import { App, clearNotices, FakeElement, WorkspaceLeaf } from "obsidian";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS } from "../src/types";
import { buildPlugin } from "./fakes/plugin";
import type { BuildResult, IndexBuildProgress } from "../src/semantic/indexer";
import { RelatedView } from "../src/view/RelatedView";
import { SemanticController, type SemanticControllerDeps } from "../src/semantic/controller";
import { ActivityStore } from "../src/activity/store";

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void;
  return { promise: new Promise<T>((done) => { resolve = done; }), resolve };
}

function makeDeps(overrides?: Partial<SemanticControllerDeps>): SemanticControllerDeps {
  const settings = { ...DEFAULT_SETTINGS, semanticEnabled: true };
  return {
    settings: () => settings,
    saveSettings: async () => {},
    manifestDir: ".obsidian/plugins/claude-companion",
    manifestId: "claude-companion",
    activity: () => ({
      start: vi.fn(() => "act-1"),
      update: vi.fn(),
      finish: vi.fn(),
      fail: vi.fn(),
      snapshot: () => ({ records: [] }),
    }) as never,
    enrichDiagnostics: () => ({ log: vi.fn() }) as never,
    router: () => ({ ollama: { hasCredentials: () => true }, localAvailable: async () => true }) as never,
    isMobile: false,
    vault: {
      adapterExists: async () => false,
      adapterRead: async () => "{}",
      adapterWrite: async () => {},
      getMarkdownFiles: () => [],
      getPdfFiles: () => [],
      getAbstractFileByPath: () => null,
      cachedRead: async () => "",
      readBinary: async () => new ArrayBuffer(0),
    },
    notice: vi.fn(),
    openChoiceModal: vi.fn(),
    mobileSourceNoteMaxBytes: 500_000,
    mobilePdfMaxBytes: 2_000_000,
    ...overrides,
  };
}

describe("semantic activity", () => {
  it("shares one rebuild and publishes chunk progress to all open views", async () => {
    const activity = new ActivityStore();
    const controller = new SemanticController(makeDeps({
      activity: () => activity,
      settings: () => ({ ...DEFAULT_SETTINGS, semanticEnabled: true, embeddingEngine: "ollama", embeddingModel: "installed-model" }),
    }));
    const completion = deferred<BuildResult>();
    const build = vi.fn(async ({ onDetailedProgress }: { onDetailedProgress: (progress: IndexBuildProgress) => void }) => {
      onDetailedProgress({ phase: "embedding", filesCompleted: 0, totalFiles: 2, chunksEmbedded: 1,
        completedFileChunks: 0, currentFileChunksCompleted: 1, currentFileChunksTotal: 10 });
      return completion.promise;
    });
    vi.spyOn(controller, "indexer").mockReturnValue({ build } as never);
    const updates: unknown[] = [];
    const unsubscribe = controller.subscribeBuildProgress((progress) => updates.push(progress));
    const first = controller.rebuildSemanticIndex();
    const second = controller.rebuildSemanticIndex();
    expect(first).toBe(second);
    await vi.waitFor(() => expect(build).toHaveBeenCalledOnce());
    expect(controller.buildProgress()).toMatchObject({ state: "running", chunksEmbedded: 1, currentFileChunksTotal: 10 });
    completion.resolve({ indexed: 2, skipped: 0, removed: 0, failureCount: 0, failures: [] });
    await first;
    expect(controller.buildProgress()).toMatchObject({ state: "succeeded", finishedAt: expect.any(Number) });
    const count = updates.length;
    unsubscribe();
    controller.destroy();
    expect(updates).toHaveLength(count);
    activity.dispose();
  });

  it("refuses to allocate a mobile embedding worker while device chat owns memory", async () => {
    const controller = new SemanticController(makeDeps({ isMobile: true, deviceChatBusy: () => true }));
    await expect(controller.builtinEmbedder().download()).rejects.toThrow("Stop on-device chat");
    controller.destroy();
  });
  it("can rebuild after device chat paused the old index operation", async () => {
    const controller = new SemanticController(makeDeps({ isMobile: true }));
    controller.indexer();
    controller.pauseForDeviceChat();
    const result = await controller.indexer()!.build();
    expect(result.aborted).not.toBe(true);
    controller.destroy();
  });
  beforeEach(() => clearNotices());

  it("says an embedding model must be chosen when an Ollama build has none", async () => {
    const activity = new ActivityStore();
    const embed = vi.fn();
    const ctrl = new SemanticController(makeDeps({
      settings: () => ({ ...DEFAULT_SETTINGS, semanticEnabled: true, embeddingEngine: "ollama", embeddingModel: "" }),
      activity: () => activity,
      router: () => ({ ollama: { hasCredentials: () => true, embed } }) as never,
    }));
    expect(await ctrl.semanticSearch("query", 3)).toEqual([]);
    await ctrl.rebuildSemanticIndex();
    expect(activity.snapshot().records[0]).toMatchObject({
      state: "needs-attention",
      details: [{ message: expect.stringMatching(/^Choose an Ollama embedding model/) }],
      recovery: [{ id: "embedding-settings" }, { id: "use-builtin-embeddings" }],
    });
    expect(ctrl.buildProgress()?.state).toBe("failed");
    expect(ctrl.indexerHealth().embeddingHealth).toBe("Choose an embedding model");
    expect(embed).not.toHaveBeenCalled();
    activity.dispose();
  });

  it("sends nothing to a custom endpoint until an embedding model is chosen, and says one must be", async () => {
    vi.useFakeTimers();
    try {
      const activity = new ActivityStore();
      const embed = vi.fn(async (_model: string, input: string[]) => input.map(() => [1, 0]));
      const note = { path: "Note.md", stat: { mtime: 1, size: 20 } };
      const notice = vi.fn();
      const settings = { ...DEFAULT_SETTINGS, semanticEnabled: true, embeddingEngine: "custom" as const, openaiCompatHost: "http://127.0.0.1:9", openaiCompatEmbeddingModel: " " };
      const base = makeDeps();
      const ctrl = new SemanticController({
        ...base,
        settings: () => settings,
        activity: () => activity,
        notice,
        router: () => ({ openaiCompat: { embed }, localAvailable: async () => true }) as never,
        vault: { ...base.vault, getMarkdownFiles: () => [note], getAbstractFileByPath: () => note, cachedRead: async () => "A note about tides." } as never,
      });
      await ctrl.catchUpIndex();
      ctrl.queueReindex(note.path);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await ctrl.semanticSearch("query", 3)).toEqual([]);
      expect(await ctrl.relatedNotes(note.path, 3)).toEqual([]);
      expect(await ctrl.relatedForTools(note.path, 3)).toEqual([]);
      await ctrl.rebuildSemanticIndex();
      expect(embed).not.toHaveBeenCalled();
      expect(activity.snapshot().records).toMatchObject([{
        state: "needs-attention",
        details: [{ message: expect.stringMatching(/^Choose an endpoint embedding model/) }],
        recovery: [{ id: "embedding-settings" }, { id: "use-builtin-embeddings" }],
      }]);
      expect(ctrl.buildProgress()?.state).toBe("failed");
      expect(ctrl.indexerHealth().embeddingHealth).toBe("Choose an embedding model");
      await ctrl.showSemanticIndexStatus();
      expect(notice.mock.calls.at(-1)?.[0]).toMatch(/^Choose an embedding model/);

      settings.openaiCompatEmbeddingModel = "served-embed";
      await ctrl.rebuildSemanticIndex();
      expect(embed).toHaveBeenCalledWith("served-embed", expect.any(Array));
      ctrl.destroy();
      activity.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["custom", true, false, "Custom endpoint model list request succeeded"],
    ["custom", false, true, "Custom endpoint model list request failed"],
    ["ollama", false, true, "Ollama reachable"],
    ["ollama", true, false, "Ollama unreachable — searches fall back to keyword"],
  ] as const)("reports the %s engine's own check in the index status (custom model list request succeeded: %s, Ollama reachable: %s)", async (embeddingEngine, customModelsOk, ollamaUp, expected) => {
    const notice = vi.fn();
    const server = (ok: boolean) => ({ hasCredentials: () => true, test: async () => ({ ok, detail: "" }) });
    const ctrl = new SemanticController(makeDeps({
      settings: () => ({ ...DEFAULT_SETTINGS, semanticEnabled: true, embeddingEngine, embeddingModel: "embed", openaiCompatEmbeddingModel: "embed" }),
      notice,
      router: () => ({ ollama: server(ollamaUp), openaiCompat: server(customModelsOk), localAvailable: async () => true }) as never,
    }));
    await ctrl.showSemanticIndexStatus();
    expect(notice).toHaveBeenCalledOnce();
    expect(String(notice.mock.calls[0]?.[0]).split(" · ").at(-1)).toBe(expected);
    ctrl.destroy();
  });

  it("clears obsolete index failures after a successful rebuild with a different model", async () => {
    const activity = new ActivityStore();
    activity.start({ id: "semantic-index:builtin:old", kind: "semantic-index", title: "Building semantic index" });
    activity.fail("semantic-index:builtin:old", { failed: 1 });
    activity.start({ id: "semantic-index:catch-up", kind: "semantic-index", title: "Semantic index needs attention" });
    activity.fail("semantic-index:catch-up", { failed: 1 });
    const deps = makeDeps({
      settings: () => ({ ...DEFAULT_SETTINGS, semanticEnabled: true, embeddingEngine: "ollama", embeddingModel: "installed-model" }),
      activity: () => activity,
      router: () => ({ ollama: { hasCredentials: () => true } }) as never,
    });
    const ctrl = new SemanticController(deps);
    (ctrl as unknown as { indexer: () => { build: () => Promise<BuildResult> } }).indexer = () => ({
      build: async () => ({ indexed: 2, skipped: 0, removed: 0, failureCount: 0, failures: [] }),
    });

    await ctrl.rebuildSemanticIndex();

    expect(activity.snapshot().records.map((record) => record.id)).toEqual(["semantic-index:installed-model"]);
    expect(activity.snapshot().records[0]?.state).toBe("succeeded");
    activity.dispose();
  });

  it("moves determinate index progress and partial failures out of blocking Notices", async () => {
    const activityRecords: Array<Record<string, unknown>> = [];
    const completion = deferred<BuildResult>();
    const build = vi.fn(async ({ onProgress }: { onProgress(done: number, total: number): void }) => {
      onProgress(2, 4);
      return completion.promise;
    });
    const deps = makeDeps({
      settings: () => ({ ...DEFAULT_SETTINGS, semanticEnabled: true, embeddingEngine: "ollama", embeddingModel: "installed-model" } as ReturnType<SemanticControllerDeps["settings"]>),
      router: () => ({ ollama: { hasCredentials: () => true }, localAvailable: async () => true }) as never,
      activity: () => ({
        start: vi.fn((opts: Record<string, unknown>) => { activityRecords.push({ ...opts, state: "running", completed: 0 }); return opts.id; }),
        update: vi.fn((_id: string, data: Record<string, unknown>) => { Object.assign(activityRecords[0]!, data); }),
        finish: vi.fn((_id: string, data: Record<string, unknown>) => { Object.assign(activityRecords[0]!, data, { state: "finished" }); }),
        fail: vi.fn((_id: string, data: Record<string, unknown>) => { Object.assign(activityRecords[0]!, data, { state: "needs-attention" }); }),
        snapshot: () => ({ records: activityRecords }),
      }) as never,
    });
    const ctrl = new SemanticController(deps);
    (ctrl as unknown as { indexer: () => { build: typeof build } }).indexer = () => ({ build });

    const running = ctrl.rebuildSemanticIndex();
    await Promise.resolve();
    expect(activityRecords[0]).toMatchObject({ completed: 2, total: 4, state: "running" });

    completion.resolve({
      indexed: 3,
      skipped: 1,
      removed: 0,
      failureCount: 1,
      failures: [{ path: "Research/broken.md", message: "Ollama refused connection" }],
    });
    await running;

    expect(activityRecords[0]).toMatchObject({ state: "needs-attention", succeeded: 3, failed: 1 });
    expect((activityRecords[0] as { details?: Array<{ label: string; message: string; state: string }> }).details).toEqual([
      { label: "Research/broken.md", message: "Ollama refused connection", state: "error" },
    ]);
  });

  it("renders actionable embedding recovery inside Related Notes", async () => {
    const app = new App();
    const file = app.vault.seed("Research/active.md", "Active note");
    Object.assign(app.workspace, { getActiveFile: () => file });
    const plugin = buildPlugin({
      settings: { ...structuredClone(DEFAULT_SETTINGS), semanticEnabled: true, embeddingEngine: "ollama" },
      ontology: () => null,
      noteFlows: () => ({ linkCandidates: () => [], linkedTargets: () => [] }),
    }, app);
    const runActivityRecovery = vi.spyOn(plugin.shell(), "runActivityRecovery").mockResolvedValue(undefined);
    vi.spyOn(plugin.semantic(), "relatedNotes").mockRejectedValue(new Error("connect ECONNREFUSED 127.0.0.1:11434"));
    const view = new RelatedView(new WorkspaceLeaf(app), plugin);

    await view.render();

    const root = view.contentEl as unknown as FakeElement;
    expect(root.querySelector(".cc-embedding-recovery-message")?.textContent).toContain("Companion cannot reach Ollama");
    const retry = root.querySelectorAll("button").find(({ textContent }) => textContent === "Retry connection and index");
    expect(retry).toBeDefined();
    retry?.dispatchEvent({ type: "click" });
    expect(runActivityRecovery).toHaveBeenCalledWith(expect.stringContaining("semantic-related:"), "retry-index");
    expect(plugin.activity.snapshot().records[0]?.state).toBe("needs-attention");
  });

  it("passes the current file size into incremental indexing", async () => {
    const app = new App();
    const file = app.vault.seed("Research/active.md", "Active note");
    const updateNotes = vi.fn().mockResolvedValue([]);
    const deps = makeDeps({
      vault: {
        adapterExists: async () => false,
        adapterRead: async () => "{}",
        adapterWrite: async () => {},
        getMarkdownFiles: () => [],
        getPdfFiles: () => [],
        getAbstractFileByPath: (p: string) => p === file.path ? { path: file.path, stat: { mtime: file.stat.mtime, size: file.stat.size } } : null,
        cachedRead: async () => "",
        readBinary: async () => new ArrayBuffer(0),
      },
    });
    const ctrl = new SemanticController(deps);
    const internal = ctrl as unknown as {
      reindexQueue: Set<string>;
      reindexTimer: number | null;
      flushReindex(): Promise<void>;
    };
    internal.reindexQueue.add(file.path);
    internal.reindexTimer = null;
    (ctrl as unknown as { indexer: () => { updateNotes: typeof updateNotes } }).indexer = () => ({ updateNotes });
    (ctrl as unknown as { canEmbedWithoutDownload: () => Promise<boolean> }).canEmbedWithoutDownload = async () => true;

    await internal.flushReindex();

    expect(updateNotes).toHaveBeenCalledWith(
      [{ path: file.path, mtime: file.stat.mtime, size: file.stat.size }],
      {},
    );
  });

  it("records incremental indexing failures for recovery", async () => {
    const app = new App();
    const file = app.vault.seed("Research/active.md", "Active note");
    const failedActivities: Array<{ id: string; failed: number; details: unknown[] }> = [];
    const deps = makeDeps({
      vault: {
        adapterExists: async () => false,
        adapterRead: async () => "{}",
        adapterWrite: async () => {},
        getMarkdownFiles: () => [],
        getPdfFiles: () => [],
        getAbstractFileByPath: (p: string) => p === file.path ? { path: file.path, stat: { mtime: file.stat.mtime, size: file.stat.size } } : null,
        cachedRead: async () => "",
        readBinary: async () => new ArrayBuffer(0),
      },
      activity: () => ({
        start: vi.fn((opts: { id: string }) => opts.id),
        update: vi.fn(),
        finish: vi.fn(),
        fail: vi.fn((id: string, data: { failed: number; details: unknown[] }) => { failedActivities.push({ id, ...data }); }),
        snapshot: () => ({ records: failedActivities.map((a) => ({ ...a, state: "needs-attention" })) }),
      }) as never,
    });
    const ctrl = new SemanticController(deps);
    const internal = ctrl as unknown as {
      reindexQueue: Set<string>;
      reindexTimer: number | null;
      flushReindex(): Promise<void>;
    };
    internal.reindexQueue.add(file.path);
    internal.reindexTimer = null;
    (ctrl as unknown as { indexer: () => { updateNotes: ReturnType<typeof vi.fn> } }).indexer = () => ({
      updateNotes: vi.fn().mockResolvedValue([{ path: file.path, error: new Error("Embedding failed") }]),
    });
    (ctrl as unknown as { canEmbedWithoutDownload: () => Promise<boolean> }).canEmbedWithoutDownload = async () => true;

    await internal.flushReindex();

    expect(failedActivities).toHaveLength(1);
    expect(failedActivities[0]?.id).toBe(`semantic-index:incremental:${file.path}`);
    expect(failedActivities[0]?.failed).toBe(1);
    expect(failedActivities[0]?.details).toEqual([
      expect.objectContaining({ label: file.path, state: "error" }),
    ]);
  });
});
