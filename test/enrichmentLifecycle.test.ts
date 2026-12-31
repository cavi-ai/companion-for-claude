import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("obsidian", async (importOriginal) => ({
  ...await importOriginal<typeof import("obsidian")>(),
  PluginSettingTab: class {},
}));

import { App, FakeElement, getLastOpenedModal, parseYaml, Platform, TFile, WorkspaceLeaf } from "obsidian";
import type ClaudeCompanionPlugin from "../src/main";
import { DEFAULT_SETTINGS, type PluginSettings } from "../src/types";
import { buildPlugin } from "./fakes/plugin";
import { ExtractError } from "../src/sources/extract";
import { EnrichmentQualityError } from "../src/sources/enrichmentQuality";
import { InboxView, INBOX_VIEW_TYPE } from "../src/view/InboxView";
import { ChoiceModal } from "../src/view/ChoiceModal";
import type { WorkspaceViews } from "../src/view/workspaceViews";
import { SourceEnrichmentController, type SourceEnrichmentControllerDeps } from "../src/sources/controller";
import { readFrontmatter } from "../src/markdown/frontmatter";

type EnrichRunOutcome = Awaited<ReturnType<WorkspaceViews["enrichInboxItem"]>>;

interface ControllerPrivates {
  enrichTimers: Map<string, number>;
  enrichPending: Map<string, unknown>;
  enrichQueueRunning: boolean;
  enrichRecentlyWritten: Set<string>;
  enrichRecentlyWrittenExpiryTimers: Map<string, number>;
}

function testControllerDeps(overrides: Partial<SourceEnrichmentControllerDeps> = {}): SourceEnrichmentControllerDeps {
  return {
    settings: () => ({ ...DEFAULT_SETTINGS, sourceCaptureConsent: "allow", sourceCaptureEnabled: true, sourceEnrichOnCreate: true, sourceInboxFolder: "Clippings" }) as PluginSettings,
    saveSettings: async () => {},
    resolveTags: (tags) => tags,
    isMobile: false,
    mobileSourceNoteMaxBytes: 5 * 1024 * 1024,
    enrichApp: undefined as never,
    vault: { cachedRead: async () => "" },
    activity: () => ({ start: vi.fn(() => "a"), finish: vi.fn(), fail: vi.fn() }) as never,
    enrichDiagnostics: () => ({ log: vi.fn() }) as never,
    router: () => ({ utilitySelection: async () => ({}), completeResolved: vi.fn() }) as never,
    suspendReindex: () => () => {},
    isUtilityLifecycleActive: () => true,
    assertUtilityLifecycleActive: () => {},
    utilityLifecycleEnded: () => false,
    utilityLifecycleGeneration: () => 0,
    onEnrichQueueIdle: () => {},
    notice: () => {},
    openChoiceModal: () => ({ close() {} }),
    ...overrides,
  };
}

const settle = async (turns = 12): Promise<void> => {
  for (let turn = 0; turn < turns; turn++) await Promise.resolve();
};

function inboxPlugin(
  app: App,
  enrichInboxItem: (file: TFile, options?: { inline?: boolean }) => Promise<EnrichRunOutcome>,
): ClaudeCompanionPlugin {
  return buildPlugin({
    settings: { ...DEFAULT_SETTINGS, sourceCaptureEnabled: true, sourceInboxFolder: "Clippings" },
    views: () => ({ enrichInboxItem }),
    utilityRouting: () => ({ backendLabel: () => "Ollama · utility-model" }),
    suspendReindex: () => () => {},
  }, app);
}

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void;
  return { promise: new Promise<T>((done) => { resolve = done; }), resolve };
}

afterEach(() => {
  Platform.isMobile = false;
  Platform.isDesktop = true;
  vi.useRealTimers();
});

describe("explicit source enrichment", () => {
  it("Manual only blocks automatic requests but lets a manual Inbox operation enrich the note", async () => {
    const app = new App();
    const file = app.vault.seed("Clippings/Manual.md", "---\nsource: https://example.org/article\n---\n\nUseful article body.");
    const complete = vi.fn(async () => ({ text: JSON.stringify({ title: "Useful article", site: "Example", summary: "Useful summary." }) }));
    const selection = { provider: { id: "anthropic", label: "Claude" }, model: "audit-model" };
    const controller = new SourceEnrichmentController(testControllerDeps({
      settings: () => ({ ...DEFAULT_SETTINGS, sourceCaptureConsent: "deny", sourceEnrichOnCreate: false }),
      enrichApp: app,
      vault: { cachedRead: async () => app.vault.read(file) },
      router: () => ({ utilitySelection: async () => selection, completeResolved: complete }) as never,
    }));
    expect(await controller.enrichFile(file, false, "automatic")).toMatchObject({ status: "skipped" });
    expect(complete).not.toHaveBeenCalled();
    expect(await controller.enrichFile(file, false)).toMatchObject({ status: "enriched" });
    expect(complete).toHaveBeenCalledTimes(1);
    expect(await app.vault.read(file)).toContain("source_enriched: true");
  });

  it("leaves empty notes and zero-byte files alone and sends nothing to the model", async () => {
    const app = new App();
    const blank = app.vault.seed("Clippings/Untitled.md", "");
    const propertiesOnly = app.vault.seed("Clippings/Tagged.md", "---\ntags: [inbox]\n---\n\n");
    const csv = app.vault.seed("Clippings/empty.csv", "");
    const complete = vi.fn(async () => ({ text: JSON.stringify({ title: "Guess", site: "Example", summary: "Guess." }) }));
    const notices: string[] = [];
    const controller = new SourceEnrichmentController(testControllerDeps({
      enrichApp: app,
      vault: { cachedRead: async (path: string) => app.vault.read(app.vault.getAbstractFileByPath(path) as TFile) },
      router: () => ({ utilitySelection: async () => ({ provider: { id: "anthropic" } }), completeResolved: complete }) as never,
      notice: (message) => { notices.push(message); },
    }));
    expect(await controller.enrichFile(blank, false, "automatic")).toEqual({ status: "skipped", reason: "Untitled is empty." });
    expect(await controller.enrichFile(csv, false)).toEqual({ status: "skipped", reason: "empty is empty." });
    expect(await controller.runEnrich(propertiesOnly)).toEqual({ status: "skipped", reason: "Tagged is empty." });
    expect(complete).not.toHaveBeenCalled();
    expect(notices).toEqual(["Tagged is empty."]);
    expect(await app.vault.read(propertiesOnly)).toBe("---\ntags: [inbox]\n---\n\n");
  });

  it("Enrich note as source leaves an already enriched note alone and sends nothing to the model", async () => {
    const app = new App();
    const before = "---\nsource_enriched: true\ntitle: Done\n---\n\nArticle body.";
    const file = app.vault.seed("Clippings/Done.md", before);
    const complete = vi.fn(async () => ({ text: JSON.stringify({ title: "Again", site: "Example", summary: "Again." }) }));
    const notices: string[] = [];
    const controller = new SourceEnrichmentController(testControllerDeps({
      enrichApp: app,
      vault: { cachedRead: async () => app.vault.read(file) },
      router: () => ({ utilitySelection: async () => ({ provider: { id: "anthropic" } }), completeResolved: complete }) as never,
      notice: (message) => { notices.push(message); },
    }));
    expect(await controller.runEnrich(file)).toEqual({ status: "skipped", reason: "Done is already enriched." });
    expect(complete).not.toHaveBeenCalled();
    expect(await app.vault.read(file)).toBe(before);
    expect(notices).toEqual(["Done is already enriched."]);
  });

  it("dates a successful enrichment and only refreshes it on an explicit re-run", async () => {
    const app = new App();
    const file = app.vault.seed("Clippings/Plants.md", "Garden plants need regular watering.");
    const complete = vi.fn(async () => ({ text: JSON.stringify({ title: "Garden plants", site: "Example", summary: "How to water garden plants." }) }));
    const controller = new SourceEnrichmentController(testControllerDeps({
      enrichApp: app,
      vault: { cachedRead: async () => app.vault.read(file) },
      router: () => ({ utilitySelection: async () => ({ provider: { id: "anthropic" } }), completeResolved: complete }) as never,
    }));
    const initial = "2026-01-01T12:00:00.000Z";
    const later = "2026-01-02T12:00:00.000Z";
    vi.useFakeTimers();
    vi.setSystemTime(new Date(initial));
    expect(await controller.runEnrich(file, false)).toEqual({ status: "enriched" });
    const first = await app.vault.read(file);
    expect(readFrontmatter(first, parseYaml)).toMatchObject({ enriched_at: initial, captured_at: initial });
    vi.setSystemTime(new Date(later));
    expect(await controller.runEnrich(file, false)).toMatchObject({ status: "skipped" });
    expect(await app.vault.read(file)).toBe(first);
    expect(complete).toHaveBeenCalledTimes(1);
    expect(await controller.runEnrich(file, false, true)).toEqual({ status: "enriched" });
    expect(readFrontmatter(await app.vault.read(file), parseYaml)).toMatchObject({ enriched_at: later, captured_at: initial });
  });

  it("skips a CSV whose dated sidecar already exists without sending another model request", async () => {
    const app = new App();
    const file = app.vault.seed("Clippings/Harvest.csv", "month,units\nMay,10\nJune,20");
    const complete = vi.fn(async () => ({ text: JSON.stringify({ title: "Harvest", summary: "Monthly harvest totals." }) }));
    const controller = new SourceEnrichmentController(testControllerDeps({
      enrichApp: app,
      vault: { cachedRead: async () => app.vault.read(file) },
      router: () => ({ utilitySelection: async () => ({ provider: { id: "anthropic" } }), completeResolved: complete }) as never,
    }));
    expect(await controller.enrichFile(file, false)).toEqual({ status: "enriched" });
    const [sidecar] = app.vault.getMarkdownFiles();
    const before = await app.vault.read(sidecar!);
    expect(readFrontmatter(before, parseYaml)).toMatchObject({ asset: file.path, enriched_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/) });
    expect(await controller.enrichFile(file, false)).toMatchObject({ status: "skipped" });
    expect(await controller.runEnrich(file, false)).toMatchObject({ status: "skipped" });
    expect(complete).toHaveBeenCalledTimes(1);
    expect(await app.vault.read(sidecar!)).toBe(before);
    expect(app.vault.getMarkdownFiles()).toEqual([sidecar]);

    await app.vault.modify(file, "month,units\nMay,15\nJune,20");
    expect(await controller.runEnrich(file, false)).toEqual({ status: "enriched" });
    expect(await controller.runEnrich(file, false)).toMatchObject({ status: "skipped" });
    expect(complete).toHaveBeenCalledTimes(2);
    expect(app.vault.getMarkdownFiles()).toEqual([sidecar]);
  });
});

describe("enrichment lifecycle", () => {
  it("coalesces a manual source command with Inbox enrichment through the real extraction and write", async () => {
    const app = new App();
    const file = app.vault.seed("Clippings/shared.md", "An article body.");
    const release = deferred<void>();
    let calls = 0;
    const controller = new SourceEnrichmentController(testControllerDeps({
      enrichApp: app as never,
      vault: { cachedRead: async () => app.vault.read(file) },
      router: () => ({
        utilitySelection: async () => ({ provider: { id: "claude" } }),
        completeResolved: async () => {
          calls++;
          await release.promise;
          return { text: JSON.stringify({ title: "An article", site: "Example", summary: "An article summary." }) };
        },
      }) as never,
    }));
    const manual = controller.runEnrich(file, false);
    const inbox = controller.enrichFile(file, false);
    await vi.waitFor(() => expect(calls).toBeGreaterThan(0));
    release.resolve();
    expect(await Promise.all([manual, inbox])).toEqual([{ status: "enriched" }, { status: "enriched" }]);
    expect(calls).toBe(1);
    expect(await app.vault.read(file)).toContain("source_enriched: true");
    controller.destroy();
  });

  it("single-flights the same clip across automatic and Inbox enrichment", async () => {
    vi.useFakeTimers();
    const app = new App();
    const file = app.vault.seed("Clippings/same.md", "Same clip");
    const release = deferred<void>();
    const started: string[] = [];
    let active = 0;
    let maxActive = 0;
    const controller = new SourceEnrichmentController(testControllerDeps({
      enrichApp: app as never,
      vault: { cachedRead: async (path) => { const f = app.vault.getAbstractFileByPath(path); return f ? await app.vault.cachedRead(f as TFile) : ""; } },
    }));
    vi.spyOn(controller as unknown as { performEnrich: SourceEnrichmentController["runEnrich"] }, "performEnrich").mockImplementation(async (candidate) => {
      started.push(candidate.path);
      active++;
      maxActive = Math.max(maxActive, active);
      await release.promise;
      active--;
      return { status: "enriched" };
    });
    const plugin = buildPlugin({ _enrichment: controller }, app);

    controller.queueEnrich(file);
    await vi.advanceTimersByTimeAsync(1500);
    await settle();
    const inbox = plugin.views().enrichInboxItem(file, { inline: true, refreshInboxViews: false });
    await settle();

    expect(started).toEqual([file.path]);
    expect(maxActive).toBe(1);

    release.resolve();
    await expect(inbox).resolves.toEqual({ status: "enriched" });
    await settle();
    expect((controller as unknown as ControllerPrivates).enrichQueueRunning).toBe(false);
  });

  it("serializes different clips across automatic and Inbox enrichment", async () => {
    vi.useFakeTimers();
    const app = new App();
    const automatic = app.vault.seed("Clippings/automatic.md", "Automatic clip");
    const inbox = app.vault.seed("Clippings/inbox.md", "Inbox clip");
    const releaseAutomatic = deferred<void>();
    const started: string[] = [];
    let active = 0;
    let maxActive = 0;
    const controller = new SourceEnrichmentController(testControllerDeps({
      enrichApp: app as never,
      vault: { cachedRead: async (path) => { const f = app.vault.getAbstractFileByPath(path); return f ? await app.vault.cachedRead(f as TFile) : ""; } },
    }));
    vi.spyOn(controller as unknown as { performEnrich: SourceEnrichmentController["runEnrich"] }, "performEnrich").mockImplementation(async (candidate) => {
      started.push(candidate.path);
      active++;
      maxActive = Math.max(maxActive, active);
      if (candidate.path === automatic.path) await releaseAutomatic.promise;
      active--;
      return { status: "enriched" };
    });
    const plugin = buildPlugin({ _enrichment: controller }, app);

    controller.queueEnrich(automatic);
    await vi.advanceTimersByTimeAsync(1500);
    await settle();
    const inboxResult = plugin.views().enrichInboxItem(inbox, { inline: true, refreshInboxViews: false });
    await settle();

    expect(started).toEqual([automatic.path]);
    expect(maxActive).toBe(1);

    releaseAutomatic.resolve();
    await expect(inboxResult).resolves.toEqual({ status: "enriched" });
    expect(started).toEqual([automatic.path, inbox.path]);
    expect(maxActive).toBe(1);
  });

  it("serializes a burst of automatic Clipper enrichments and continues after one fails", async () => {
    vi.useFakeTimers();
    const first = new TFile("Clippings/first.md", "First", 0);
    const second = new TFile("Clippings/second.md", "Second", 0);
    const third = new TFile("Clippings/third.md", "Third", 0);
    const releaseFirst = deferred<void>();
    const started: string[] = [];
    let active = 0;
    let maxActive = 0;
    const activityRecords: Array<Record<string, unknown>> = [];
    const controller = new SourceEnrichmentController(testControllerDeps({
      activity: () => ({
        start: vi.fn((opts: { id: string }) => { activityRecords.push({ ...opts, state: "needs-attention" }); return opts.id; }),
        finish: vi.fn(),
        fail: vi.fn((_id: string, data: Record<string, unknown>) => { Object.assign(activityRecords[activityRecords.length - 1]!, data); }),
      }) as never,
    }));
    vi.spyOn(controller, "enrichFile").mockImplementation(async (file) => {
      started.push(file.path);
      active++;
      maxActive = Math.max(maxActive, active);
      if (file.path === first.path || file.path === second.path) await releaseFirst.promise;
      active--;
      if (file.path === second.path) throw new Error("malformed clipping");
      return { status: "enriched" };
    });

    controller.queueEnrich(first);
    controller.queueEnrich(second);
    controller.queueEnrich(third);
    await vi.advanceTimersByTimeAsync(1500);
    await settle();

    expect(started).toEqual([first.path]);
    expect(maxActive).toBe(1);

    releaseFirst.resolve();
    await settle(24);
    expect(started).toEqual([first.path, second.path, third.path]);
    expect(maxActive).toBe(1);
    const state = controller as unknown as ControllerPrivates;
    expect(state.enrichPending.size).toBe(0);
    expect(state.enrichQueueRunning).toBe(false);
    expect(activityRecords).toEqual(expect.arrayContaining([
      expect.objectContaining({ state: "needs-attention", details: [expect.objectContaining({ message: "malformed clipping" })] }),
    ]));
  });

  it("fires onEnrichQueueIdle only after the queue drains, tolerating a throwing hook", async () => {
    vi.useFakeTimers();
    const app = new App();
    const first = app.vault.seed("Clippings/idle-1.md", "One");
    const second = app.vault.seed("Clippings/idle-2.md", "Two");
    const seen: string[] = [];
    const idleAfter: number[] = [];
    const idle = vi.fn(() => { idleAfter.push(seen.length); throw new Error("hook boom"); });
    const controller = new SourceEnrichmentController(testControllerDeps({ onEnrichQueueIdle: idle }));
    vi.spyOn(controller, "enrichFile").mockImplementation(async (file) => { seen.push(file.path); return { status: "enriched" }; });
    controller.queueEnrich(first);
    controller.queueEnrich(second);
    await vi.advanceTimersByTimeAsync(1500);
    await settle(24);
    expect(seen).toEqual([first.path, second.path]);
    expect(idleAfter.at(-1)).toBe(2);
    expect(idleAfter.every((n, i) => i === 0 || n >= (idleAfter[i - 1] as number))).toBe(true);
    expect((controller as unknown as ControllerPrivates).enrichQueueRunning).toBe(false);
  });

  it("does not fire onEnrichQueueIdle for a drain that enriched nothing", async () => {
    vi.useFakeTimers();
    const app = new App();
    const first = app.vault.seed("Clippings/skip-1.md", "One");
    const second = app.vault.seed("Clippings/skip-2.md", "Two");
    const idle = vi.fn();
    const controller = new SourceEnrichmentController(testControllerDeps({ onEnrichQueueIdle: idle }));
    vi.spyOn(controller, "enrichFile")
      .mockResolvedValueOnce({ status: "skipped", reason: "not eligible" })
      .mockResolvedValueOnce({ status: "failed", error: new Error("no") });
    controller.queueEnrich(first);
    controller.queueEnrich(second);
    await vi.advanceTimersByTimeAsync(1500);
    await settle(24);
    expect(idle).not.toHaveBeenCalled();
  });

  it("fires onEnrichQueueIdle once, after the last file settles, when one of two was enriched", async () => {
    vi.useFakeTimers();
    const app = new App();
    const first = app.vault.seed("Clippings/mix-1.md", "One");
    const second = app.vault.seed("Clippings/mix-2.md", "Two");
    const events: string[] = [];
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    const controller = new SourceEnrichmentController(testControllerDeps({ onEnrichQueueIdle: () => { events.push("idle"); } }));
    vi.spyOn(controller, "enrichFile").mockImplementation(async (file) => {
      events.push(`start:${file.path}`);
      await gate;
      events.push(`done:${file.path}`);
      return file.path === first.path ? { status: "enriched" } : { status: "skipped", reason: "no" };
    });
    controller.queueEnrich(first);
    controller.queueEnrich(second);
    await vi.advanceTimersByTimeAsync(1500);
    open();
    await settle(24);
    expect(events).toEqual([`start:${first.path}`, `done:${first.path}`, `start:${second.path}`, `done:${second.path}`, "idle"]);
  });

  it("does not fire onEnrichQueueIdle once the utility lifecycle has ended", async () => {
    vi.useFakeTimers();
    const app = new App();
    const file = app.vault.seed("Clippings/idle-ended.md", "One");
    let ended = false;
    const idle = vi.fn();
    const controller = new SourceEnrichmentController(testControllerDeps({ onEnrichQueueIdle: idle, utilityLifecycleEnded: () => ended }));
    vi.spyOn(controller, "enrichFile").mockImplementation(async () => { ended = true; return { status: "enriched" }; });
    controller.queueEnrich(file);
    await vi.advanceTimersByTimeAsync(1500);
    await settle(24);
    expect(idle).not.toHaveBeenCalled();
  });

  it("surfaces a consent persistence failure and lets the automatic queue continue", async () => {
    vi.useFakeTimers();
    const app = new App();
    const first = app.vault.seed("Clippings/first.md", "First clip");
    const second = app.vault.seed("Clippings/second.md", "Second clip");
    const saveSettings = vi.fn()
      .mockRejectedValueOnce(new Error("settings disk full"))
      .mockResolvedValue(undefined);
    const settings = { ...DEFAULT_SETTINGS, sourceCaptureConsent: "ask" as string, sourceCaptureEnabled: true, sourceEnrichOnCreate: true, sourceInboxFolder: "Clippings" };
    const activityRecords: Array<Record<string, unknown>> = [];
    const controller = new SourceEnrichmentController(testControllerDeps({
      settings: () => settings as PluginSettings,
      saveSettings,
      enrichApp: app as never,
      vault: { cachedRead: async (path) => { const f = app.vault.getAbstractFileByPath(path); return f ? await app.vault.cachedRead(f as TFile) : ""; } },
      activity: () => ({
        start: vi.fn((opts: { id: string }) => { activityRecords.push({ ...opts, state: "needs-attention" }); return opts.id; }),
        finish: vi.fn(),
        fail: vi.fn((_id: string, data: Record<string, unknown>) => { Object.assign(activityRecords[activityRecords.length - 1]!, data); }),
      }) as never,
      openChoiceModal: (opts) => { const m = new ChoiceModal(app, opts); m.open(); return m; },
    }));

    controller.queueEnrich(first);
    await vi.advanceTimersByTimeAsync(1500);
    const allow = (getLastOpenedModal()?.contentEl as unknown as FakeElement).querySelectorAll("button").find(({ textContent }) => textContent === "Enrich automatically");
    allow?.dispatchEvent({ type: "click" });
    await settle(24);

    const state = controller as unknown as ControllerPrivates;
    expect(state.enrichQueueRunning).toBe(false);
    expect(activityRecords[0]).toMatchObject({ state: "needs-attention", details: [expect.objectContaining({ message: "settings disk full" })] });

    controller.queueEnrich(second);
    await vi.advanceTimersByTimeAsync(1500);
    const deny = (getLastOpenedModal()?.contentEl as unknown as FakeElement).querySelectorAll("button").find(({ textContent }) => textContent === "Manual only");
    deny?.dispatchEvent({ type: "click" });
    await settle(24);
    expect(state.enrichQueueRunning).toBe(false);
    expect(state.enrichPending.size).toBe(0);
  });

  it("treats persisted manual-only consent as an immediate skip without reopening consent", async () => {
    vi.useFakeTimers();
    const app = new App();
    const file = app.vault.seed("Clippings/manual.md", "Manual clip");
    const opened = vi.spyOn(ChoiceModal.prototype, "open");
    const controller = new SourceEnrichmentController(testControllerDeps({
      settings: () => ({ ...DEFAULT_SETTINGS, sourceCaptureConsent: "deny", sourceCaptureEnabled: true, sourceEnrichOnCreate: true, sourceInboxFolder: "Clippings" }) as PluginSettings,
      enrichApp: app as never,
      vault: { cachedRead: async (path) => { const f = app.vault.getAbstractFileByPath(path); return f ? await app.vault.cachedRead(f as TFile) : ""; } },
    }));

    controller.queueEnrich(file);
    await vi.advanceTimersByTimeAsync(1500);
    await settle();

    expect(opened).not.toHaveBeenCalled();
    expect((controller as unknown as ControllerPrivates).enrichQueueRunning).toBe(false);
  });

  it("publishes honest per-file batch percentage and retains partial failures", async () => {
    const app = new App();
    app.vault.seed("Clippings/first.md", "First clip");
    app.vault.seed("Clippings/second.md", "Second clip");
    const first = deferred<EnrichRunOutcome>();
    const second = deferred<EnrichRunOutcome>();
    let call = 0;
    const plugin = inboxPlugin(app, async () => (++call === 1 ? first.promise : second.promise));
    const view = new InboxView(new WorkspaceLeaf(app), plugin);
    await view.render();

    (view.contentEl as unknown as FakeElement).querySelector(".cc-inbox-enrich-all")?.dispatchEvent({ type: "click" });
    expect(plugin.activity.snapshot().records[0]).toMatchObject({
      id: "source-enrichment:inbox-batch", completed: 0, total: 2, percent: 0, state: "running",
    });

    first.resolve({ status: "enriched" });
    await settle();
    expect(plugin.activity.snapshot().records[0]).toMatchObject({ completed: 1, total: 2, percent: 50, succeeded: 1, failed: 0 });

    second.resolve({ status: "failed", error: new Error("Ollama refused connection") });
    await settle(24);
    expect(plugin.activity.snapshot().records[0]).toMatchObject({
      completed: 2, total: 2, percent: 100, succeeded: 1, failed: 1, state: "needs-attention",
    });
    expect(plugin.activity.snapshot().records[0]?.details).toEqual(expect.arrayContaining([
      expect.objectContaining({ label: "Clippings/first.md", state: "success" }),
      expect.objectContaining({ label: "Clippings/second.md", message: "Ollama refused connection", state: "error" }),
    ]));
  });

  it("continues enriching remaining Inbox notes after an EnrichmentQualityError and shows per-file error immediately", async () => {
    const app = new App();
    app.vault.seed("Clippings/bad-author.md", "First clip");
    app.vault.seed("Clippings/second.md", "Second clip");
    app.vault.seed("Clippings/third.md", "Third clip");
    const second = deferred<EnrichRunOutcome>();
    const seen: string[] = [];
    const plugin = inboxPlugin(app, async (file) => {
      seen.push(file.path);
      if (file.path === "Clippings/bad-author.md") {
        return { status: "failed", error: new EnrichmentQualityError(["fields.author: expected string"]) };
      }
      if (file.path === "Clippings/second.md") return second.promise;
      return { status: "enriched" };
    });
    const view = new InboxView(new WorkspaceLeaf(app), plugin);
    await view.render();

    (view.contentEl as unknown as FakeElement).querySelector(".cc-inbox-enrich-all")?.dispatchEvent({ type: "click" });
    await settle(12);

    expect(seen).toEqual(["Clippings/bad-author.md", "Clippings/second.md"]);
    const runningStatuses = (view.contentEl as unknown as FakeElement).querySelectorAll(".cc-inbox-enrichment-status").map((el) => el.textContent);
    expect(runningStatuses[0]).toContain("fields.author: expected string");
    expect(runningStatuses[1]).toBe("Enriching…");
    expect(runningStatuses[2]).toBe("Waiting…");

    second.resolve({ status: "enriched" });
    await settle(24);

    expect(seen).toEqual(["Clippings/bad-author.md", "Clippings/second.md", "Clippings/third.md"]);
    expect(plugin.activity.snapshot().records[0]).toMatchObject({
      completed: 3,
      total: 3,
      succeeded: 2,
      failed: 1,
      state: "needs-attention",
    });
  });

  it("stops a mobile batch after one exhausted extraction contract instead of sending every remaining clip", async () => {
    Platform.isMobile = true;
    Platform.isDesktop = false;
    const app = new App();
    app.vault.seed("Clippings/first.md", "First clip");
    app.vault.seed("Clippings/second.md", "Second clip");
    app.vault.seed("Clippings/third.md", "Third clip");
    let calls = 0;
    const plugin = inboxPlugin(app, async () => {
      calls++;
      return { status: "failed", error: new ExtractError(["reply was not valid JSON"]) };
    });
    const view = new InboxView(new WorkspaceLeaf(app), plugin);
    await view.render();

    (view.contentEl as unknown as FakeElement).querySelector(".cc-inbox-enrich-all")?.dispatchEvent({ type: "click" });
    await settle(32);

    expect(calls).toBe(1);
    expect((view.contentEl as unknown as FakeElement).querySelector(".cc-inbox-operation-status")?.textContent)
      .toMatch(/stopped.*2.*not attempted/i);
    expect(plugin.activity.snapshot().records[0]).toMatchObject({
      completed: 1,
      total: 3,
      failed: 1,
      state: "needs-attention",
    });
  });

  it("keeps a successfully enriched clip out of the pending Inbox while metadata parsing catches up", async () => {
    const app = new App();
    const file = app.vault.seed("Clippings/large.md", "Large clip");
    const plugin = inboxPlugin(app, async () => ({ status: "enriched" }));
    const view = new InboxView(new WorkspaceLeaf(app), plugin);
    await view.render();

    (view.contentEl as unknown as FakeElement).querySelector(".cc-inbox-enrich")?.dispatchEvent({ type: "click" });
    await settle(24);

    expect((view.contentEl as unknown as FakeElement).querySelector(".cc-inbox-enrich-all")).toBeNull();
    expect((view.contentEl as unknown as FakeElement).querySelector(".setting-item-description")?.textContent)
      .toContain("Inbox zero");
    expect((view.contentEl as unknown as FakeElement).querySelector(".cc-inbox-typed-count")?.textContent)
      .toBe("1 enriched");
    expect(app.metadataCache.getFileCache(file)?.frontmatter).toBeUndefined();
  });

  it("reconciles optimistic Inbox state after metadata confirms the enrichment", async () => {
    const app = new App();
    const file = app.vault.seed("Clippings/reconciled.md", "Clip");
    const plugin = inboxPlugin(app, async () => ({ status: "enriched" }));
    const view = new InboxView(new WorkspaceLeaf(app), plugin);
    await view.render();

    (view.contentEl as unknown as FakeElement).querySelector(".cc-inbox-enrich")?.dispatchEvent({ type: "click" });
    await settle(24);
    app.vault.frontmatters.set(file.path, { source_enriched: true });
    await view.render();
    app.vault.frontmatters.delete(file.path);
    await view.render();

    expect((view.contentEl as unknown as FakeElement).querySelector(".cc-inbox-enrich-all")).not.toBeNull();
  });

  it("catches a regression that rescans the full Inbox for every item in enrich-all", async () => {
    vi.useFakeTimers();
    const app = new App();
    const pendingCount = 4;
    const enrichedCount = 4;
    for (let index = 0; index < pendingCount; index++) {
      app.vault.seed(`Clippings/pending-${index}.md`, `Private clip ${index}.`);
    }
    for (let index = 0; index < enrichedCount; index++) {
      app.vault.seed(`Clippings/enriched-${index}.md`, "No unlinked mentions.", {
        frontmatter: { source_enriched: true },
      });
    }

    const plugin = buildPlugin({
      settings: {
        ...DEFAULT_SETTINGS,
        sourceCaptureEnabled: true,
        sourceCaptureConsent: "allow",
        sourceInboxFolder: "Clippings",
        utilityBackend: "custom",
        openaiCompatHost: "https://models.example.com/v1",
        openaiCompatModel: "remote-model",
      },
      suspendReindex: () => () => {},
    }, app);
    vi.spyOn(plugin.router().openaiCompat, "complete").mockImplementation(async () => {
      await new Promise<void>((resolve) => window.setTimeout(resolve, 150));
      return JSON.stringify({
        title: "Useful private capture",
        site: "Vault",
        summary: "A concise private capture summary.",
      });
    });
    const view = new InboxView(new WorkspaceLeaf(app), plugin);
    app.workspace = {
      getLeaf: () => ({ openFile: async () => undefined }),
      getLeavesOfType: (type: string) => type === INBOX_VIEW_TYPE ? [{ view }] : [],
    } as never;

    const vault = app.vault as unknown as {
      cachedRead(file: TFile): Promise<string>;
      process(file: TFile, transform: (current: string) => string): Promise<string>;
    };
    const cachedRead = vault.cachedRead.bind(vault);
    const processFile = vault.process.bind(vault);
    const metadataCache = app.metadataCache as unknown as { trigger(name: string, file: TFile): void };
    let reads = 0;
    vault.cachedRead = async (file) => {
      reads++;
      return cachedRead(file);
    };
    vault.process = async (file, transform) => {
      const next = await processFile(file, transform);
      metadataCache.trigger("changed", file);
      return next;
    };

    await view.onOpen();
    await settle(32);
    reads = 0;
    (view.contentEl as unknown as FakeElement).querySelector(".cc-inbox-enrich-all")?.dispatchEvent({ type: "click" });
    await vi.advanceTimersByTimeAsync(1000);
    await settle(160);

    expect((view.contentEl as unknown as FakeElement).querySelector(".cc-inbox-enrich-all")).toBeNull();
    expect(reads).toBeLessThanOrEqual((pendingCount * 2) + (enrichedCount * 2));
    plugin.onunload();
  });

  it("catches a regression that leaves queued enrichment or expiry work alive after unload", () => {
    vi.useFakeTimers();
    let ended = false;
    const controller = new SourceEnrichmentController(testControllerDeps({
      utilityLifecycleEnded: () => ended,
      isUtilityLifecycleActive: () => !ended,
    }));
    const file = new TFile("Clippings/later.md", "Later", 0);
    const plugin = buildPlugin({ _enrichment: controller });

    controller.queueEnrich(file);
    controller.markEnrichRecentlyWritten(file.path);
    expect(vi.getTimerCount()).toBe(2);

    ended = true;
    plugin.onunload();
    controller.markEnrichRecentlyWritten("Clippings/stale.md");
    vi.runAllTimers();

    const state = controller as unknown as ControllerPrivates;
    expect(state.enrichTimers.size).toBe(0);
    expect(state.enrichPending.size).toBe(0);
    expect(state.enrichRecentlyWrittenExpiryTimers.size).toBe(0);
    expect(state.enrichRecentlyWritten.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("catches a regression that reports an Inbox enrichment failure only through a Notice", async () => {
    const app = new App();
    app.vault.seed("Clippings/failed.md", "Private clip");
    const plugin = inboxPlugin(app, async () => ({ status: "failed", error: new Error("remote model unavailable") }));
    const view = new InboxView(new WorkspaceLeaf(app), plugin);

    await view.render();
    const button = (view.contentEl as unknown as FakeElement).querySelector(".cc-inbox-enrich");
    button?.dispatchEvent({ type: "click" });
    await settle();

    const status = (view.contentEl as unknown as FakeElement).querySelector(".cc-inbox-enrichment-status");
    expect(status?.textContent).toContain("remote model unavailable");
    expect(status?.classList.has("cc-inbox-enrichment-error")).toBe(true);
  });

  it("catches a regression that leaves an Inbox batch locked after one file fails", async () => {
    const app = new App();
    app.vault.seed("Clippings/failed.md", "Private clip");
    app.vault.seed("Clippings/next.md", "Another clip");
    let calls = 0;
    const plugin = inboxPlugin(app, async () => {
      if (++calls === 1) return { status: "failed", error: new Error("remote model unavailable") };
      return { status: "enriched" };
    });
    const view = new InboxView(new WorkspaceLeaf(app), plugin);

    await view.render();
    const button = (view.contentEl as unknown as FakeElement).querySelector(".cc-inbox-enrich-all");
    button?.dispatchEvent({ type: "click" });
    await settle(32);

    const retry = (view.contentEl as unknown as FakeElement).querySelector(".cc-inbox-enrich-all");
    expect(retry?.disabled).toBe(false);
    expect((view.contentEl as unknown as FakeElement).querySelector(".cc-inbox-enrichment-status")?.textContent)
      .toContain("remote model unavailable");
  });

  it("removes a completed single-note control when its first render rejects", async () => {
    const app = new App();
    app.vault.seed("Clippings/single.md", "Private clip");
    const plugin = inboxPlugin(app, async () => ({ status: "enriched" }));
    const view = new InboxView(new WorkspaceLeaf(app), plugin);
    await view.render();
    vi.spyOn(view, "render").mockRejectedValueOnce(new Error("paint failed"));

    (view.contentEl as unknown as FakeElement).querySelector(".cc-inbox-enrich")?.dispatchEvent({ type: "click" });
    await settle();

    expect((view.contentEl as unknown as FakeElement).querySelector(".cc-inbox-enrich")).toBeNull();
    expect((view.contentEl as unknown as FakeElement).querySelector(".cc-inbox-operation-status")?.classList.has("cc-inbox-operation-success")).toBe(true);
  });

  it("removes a completed enrich-all control when its first render rejects", async () => {
    const app = new App();
    app.vault.seed("Clippings/batch.md", "Private clip");
    const plugin = inboxPlugin(app, async () => ({ status: "enriched" }));
    const view = new InboxView(new WorkspaceLeaf(app), plugin);
    await view.render();
    vi.spyOn(view, "render").mockRejectedValueOnce(new Error("paint failed"));

    (view.contentEl as unknown as FakeElement).querySelector(".cc-inbox-enrich-all")?.dispatchEvent({ type: "click" });
    await settle();

    expect((view.contentEl as unknown as FakeElement).querySelector(".cc-inbox-enrich-all")).toBeNull();
    expect((view.contentEl as unknown as FakeElement).querySelector(".cc-inbox-operation-status")?.classList.has("cc-inbox-operation-success")).toBe(true);
  });

  it("catches a regression that leaves a link-review control locked when its first render rejects", async () => {
    const app = new App();
    app.vault.seed("Clippings/linked.md", "Project Atlas", { frontmatter: { source_enriched: true } });
    app.vault.seed("Notes/Project Atlas.md", "");
    const plugin = inboxPlugin(app, async () => ({ status: "enriched" }));
    Object.assign(plugin, {
      noteFlows: () => ({
        linkCandidates: () => [{ path: "Notes/Project Atlas.md", basename: "Project Atlas", aliases: [] }],
        reviewInboxLinkSuggestions: async () => ({ appliedFiles: 0, appliedHunks: 0, conflicts: [], failures: [] }),
      }),
    });
    const view = new InboxView(new WorkspaceLeaf(app), plugin);
    await view.render();
    await settle();
    vi.spyOn(view, "render").mockRejectedValueOnce(new Error("paint failed"));

    (view.contentEl as unknown as FakeElement).querySelector(".cc-inbox-review-all")?.dispatchEvent({ type: "click" });
    await settle();

    const retry = (view.contentEl as unknown as FakeElement).querySelector(".cc-inbox-review-all");
    expect(retry?.disabled).toBe(false);
    retry?.dispatchEvent({ type: "click" });
    await settle();
    expect((view.contentEl as unknown as FakeElement).querySelector(".cc-inbox-operation-status")?.classList.has("cc-inbox-operation-success")).toBe(true);
  });

  it("catches a regression that leaves a completed control disabled when its final render rejects", async () => {
    const app = new App();
    app.vault.seed("Clippings/final-render.md", "Private clip");
    const plugin = inboxPlugin(app, async () => ({ status: "enriched" }));
    const view = new InboxView(new WorkspaceLeaf(app), plugin);
    await view.render();
    const render = view.render.bind(view);
    vi.spyOn(view, "render")
      .mockImplementationOnce(render)
      .mockRejectedValueOnce(new Error("final paint failed"));

    (view.contentEl as unknown as FakeElement).querySelector(".cc-inbox-enrich")?.dispatchEvent({ type: "click" });
    await settle();

    expect((view.contentEl as unknown as FakeElement).querySelector(".cc-inbox-enrich")).toBeNull();
    expect((view.contentEl as unknown as FakeElement).querySelector(".cc-inbox-operation-status")?.classList.has("cc-inbox-operation-success")).toBe(true);
  });
});
