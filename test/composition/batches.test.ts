import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { requestUrlMock } = vi.hoisted(() => ({ requestUrlMock: vi.fn() }));
vi.mock("obsidian", async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), requestUrl: requestUrlMock }));

import { App, clearNotices, getLastOpenedModal, getNoticeMessages, Platform, TFolder, type FakeElement } from "obsidian";
import type ClaudeCompanionPlugin from "../../src/main";
import * as webCapture from "../../src/research/webCapture";
import { DEFAULT_SETTINGS, type PluginSettings } from "../../src/types";
import { errored, MessageBatchesServer, succeeded, type SubmittedRequest } from "../fakes/messageBatches";
import { buildPlugin } from "../fakes/plugin";
import { inboxView } from "../fakes/view";

const KEY = "sk-ant-api-secret";
const BATCH = "utility-batch:msgbatch_1";
const OPTIONS = { rename: false, frontmatter: true, links: false, lint: false, reprocess: false, autoApply: true };
const plugins: ClaudeCompanionPlugin[] = [];

function rig(settings: Partial<PluginSettings> = {}, app = new App(), storage = { raw: "null" }) {
  Object.assign(app, { loadLocalStorage: () => null, saveLocalStorage: () => undefined });
  const plugin = buildPlugin({
    settings: { ...structuredClone(DEFAULT_SETTINGS), apiKey: KEY, model: "chat-model", utilityModel: "small-model", utilityBatchRuns: true, sourceInboxFolder: "Clippings", ...settings },
    loadData: async () => JSON.parse(storage.raw) as unknown,
    saveData: async (data: unknown) => { storage.raw = JSON.stringify(data); },
  }, app);
  plugins.push(plugin);
  const record = () => plugin.activity.snapshot().records.find(({ id }) => id === BATCH);
  return { app, plugin, record, saved: () => storage.raw };
}

let server: MessageBatchesServer;
beforeEach(() => {
  server = new MessageBatchesServer();
  requestUrlMock.mockReset().mockImplementation(server.handle);
  clearNotices();
});
afterEach(() => {
  for (const plugin of plugins.splice(0)) plugin.batchRuns().dispose();
  Platform.isMobile = false;
  Platform.isDesktop = true;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const about = (request: SubmittedRequest, text: string): boolean => JSON.stringify(request.params.messages).includes(text);
const extracted = (title: string): string => JSON.stringify({ title, site: "Example", summary: `About ${title}.` });
const tagged = "TITLE: T\nTAGS: gardening\nSUMMARY: A garden note.";
const posts = (): number => server.calls.filter(({ method }) => method === "POST").length;

function clippings(app: App) {
  return ["First", "Second", "Third"].map((name) => app.vault.seed(`Clippings/${name}.md`, `${name} clip body.`));
}

const modalButton = (label: string) => (getLastOpenedModal()?.contentEl as unknown as FakeElement | undefined)
  ?.querySelectorAll("button").find((button) => button.textContent === label);

async function enrichAll(plugin: ClaudeCompanionPlugin): Promise<FakeElement> {
  const view = inboxView(plugin);
  await view.render();
  const root = view.contentEl as unknown as FakeElement;
  root.querySelector(".cc-inbox-enrich-all")!.dispatchEvent({ type: "click" });
  await vi.waitFor(() => expect(root.querySelector(".cc-inbox-operation-status")?.textContent).toContain("waiting for batch results"));
  return root;
}

describe("whole-inbox enrichment in a batch", () => {
  it("submits every clip once, leaves them untouched while waiting, and enriches each from its own result", async () => {
    const { app, plugin, record } = rig();
    const files = clippings(app);
    const root = await enrichAll(plugin);
    expect(posts()).toBe(1);
    expect(server.batches.get("msgbatch_1")!.map(({ params }) => params.model)).toEqual(["small-model", "small-model", "small-model"]);
    expect(root.querySelectorAll(".cc-inbox-enrichment-status").map((el) => el.textContent)).toEqual(Array(3).fill("Waiting for batch results"));
    for (const file of files) expect(await app.vault.read(file)).not.toContain("source_enriched");

    server.finish("msgbatch_1", (request) => about(request, "Second clip body")
      ? errored("Bad request")
      : succeeded(extracted(about(request, "First clip body") ? "First title" : "Third title")));
    await plugin.shell().companionChrome().runActivityRecovery!(BATCH, "check-batch");

    expect(await app.vault.read(files[0]!)).toMatch(/source_enriched: true/);
    expect(await app.vault.read(files[0]!)).toContain("First title");
    expect(await app.vault.read(files[1]!)).toBe("Second clip body.");
    expect(await app.vault.read(files[2]!)).toContain("Third title");
    expect(record()).toMatchObject({ state: "needs-attention", succeeded: 2, failed: 1 });
    expect(posts()).toBe(1);
  });

  it("collects after a reload from data.json, which holds neither the key nor the clip text", async () => {
    const first = rig();
    const files = clippings(first.app);
    await enrichAll(first.plugin);
    first.plugin.batchRuns().dispose();
    const data = JSON.parse(first.saved()) as { utilityBatches: unknown };
    expect(JSON.stringify(data.utilityBatches)).toContain("Clippings/First.md");
    expect(JSON.stringify(data.utilityBatches)).not.toContain(KEY);
    expect(first.saved()).not.toContain("clip body");

    server.finish("msgbatch_1", () => succeeded(extracted("Garden notes")));
    const second = rig({}, first.app);
    second.plugin.batchRuns().restore(data.utilityBatches);
    await second.plugin.batchRuns().resume();
    for (const file of files) expect(await first.app.vault.read(file)).toMatch(/source_enriched: true/);
    expect(second.record()?.state).toBe("succeeded");
    expect(server.batches.size).toBe(0);
    expect((JSON.parse(second.saved()) as { utilityBatches: unknown }).utilityBatches).toEqual([]);
  });

  it("restores a batch accepted during reload before saving new settings", async () => {
    const storage = { raw: "null" };
    const first = rig({}, new App(), storage);
    const paths = clippings(first.app).map(({ path }) => path);
    let markSent!: () => void;
    let respond!: () => void;
    const sent = new Promise<void>((resolve) => { markSent = resolve; });
    const response = new Promise<void>((resolve) => { respond = resolve; });
    requestUrlMock.mockImplementation(async (request: Parameters<typeof server.handle>[0]) => {
      const reply = await server.handle(request);
      if (typeof request !== "string" && request.method === "POST" && request.url.endsWith("/batches")) {
        markSent();
        await response;
      }
      return reply;
    });
    const submitting = first.plugin.batchRuns().start("enrich", paths);
    await sent;
    first.plugin.onunload();
    const second = rig({}, first.app, storage);
    const readData = vi.spyOn(second.plugin, "loadData");
    const loading = second.plugin.loadSettings();
    await Promise.resolve();
    expect(readData).not.toHaveBeenCalled();
    respond();
    await Promise.all([submitting, loading]);
    expect(second.plugin.batchRuns().waiting("enrich")).toEqual(new Set(paths));
    second.plugin.settings.utilityModel = "new-model";
    await second.plugin.persist();
    expect(JSON.parse(storage.raw)).toMatchObject({ settings: { utilityModel: "new-model" }, utilityBatches: [{ id: "msgbatch_1" }] });
  });

  it.each(["Don't send", "Use Claude this session"])("reauthorizes malformed batch replies on mobile after restart (%s)", async (choice) => {
    Platform.isMobile = true;
    Platform.isDesktop = false;
    const settings: Partial<PluginSettings> = { utilityBackend: "ollama", ollamaHost: "http://127.0.0.1:11434" };
    const first = rig(settings);
    const files = clippings(first.app);
    const submitting = first.plugin.batchRuns().start("enrich", files.map(({ path }) => path));
    await vi.waitFor(() => expect(modalButton("Use Claude this session")).toBeDefined());
    modalButton("Use Claude this session")!.dispatchEvent({ type: "click" });
    await submitting;
    first.plugin.onunload();
    server.finish("msgbatch_1", (entry) => succeeded(about(entry, "First clip body") ? "malformed" : extracted("Garden notes")));
    const second = rig(settings, first.app);
    second.plugin.batchRuns().restore((JSON.parse(first.saved()) as { utilityBatches: unknown }).utilityBatches);
    const repaired = succeeded(extracted("Repaired clip")) as { message: object };
    const repairs = vi.fn(async () => ({ status: 200, json: repaired.message }));
    requestUrlMock.mockImplementation((request: Parameters<typeof server.handle>[0]) =>
      typeof request !== "string" && request.url.endsWith("/v1/messages") ? repairs() : server.handle(request));

    const checking = second.plugin.batchRuns().check();
    await vi.waitFor(() => expect(modalButton("Don't send")).toBeDefined());
    expect(repairs).not.toHaveBeenCalled();
    modalButton(choice)!.dispatchEvent({ type: "click" });
    await checking;
    if (choice === "Don't send") {
      expect(repairs).not.toHaveBeenCalled();
      expect(await first.app.vault.read(files[0]!)).toBe("First clip body.");
    } else {
      expect(repairs).toHaveBeenCalledTimes(1);
      expect(await first.app.vault.read(files[0]!)).toContain("Repaired clip");
    }
    expect(await first.app.vault.read(files[1]!)).toContain("source_enriched: true");
  });

  it("rejects a batch reply when the page read for a URL-only clip changes", async () => {
    vi.stubGlobal("DOMParser", class {});
    const capture = vi.spyOn(webCapture, "captureWebSource").mockResolvedValue({ markdown: "The original article." });
    const { app, plugin, record } = rig();
    const clipUrl = "https://example.com/garden";
    const clip = app.vault.seed("Clippings/Garden.md", clipUrl);
    const other = app.vault.seed("Clippings/Notes.md", "Notes about gardening.");
    await plugin.batchRuns().start("enrich", [clip.path, other.path]);
    expect(server.batches.get("msgbatch_1")?.some((entry) => about(entry, "The original article."))).toBe(true);

    capture.mockResolvedValue({ markdown: "An unrelated replacement article." });
    server.finish("msgbatch_1", () => succeeded(extracted("Original article notes")));
    await plugin.batchRuns().check();

    expect(await app.vault.read(clip)).toBe(clipUrl);
    expect(await app.vault.read(other)).toContain("source_enriched: true");
    expect(record()?.details[0]?.message).toContain("source content changed");
  });
});

describe("folder tagging in a batch", () => {
  const folder = (children: unknown[]): TFolder => Object.assign(new TFolder(), { path: "Notes", children }) as TFolder;

  async function tidyFolder(plugin: ClaudeCompanionPlugin, target: TFolder, options: typeof OPTIONS): Promise<void> {
    const before = getLastOpenedModal();
    const running = plugin.noteFlows().enrichFolderFlow(target);
    await vi.waitFor(() => expect(getLastOpenedModal()).not.toBe(before));
    const picker = getLastOpenedModal()!.contentEl as unknown as FakeElement;
    const wanted = [options.rename, options.frontmatter, options.links, options.lint, options.reprocess, options.autoApply];
    picker.querySelectorAll('[role="switch"]').forEach((el, index) => {
      if ((el.getAttribute("aria-checked") === "true") !== wanted[index]) el.querySelector("input")!.dispatchEvent({ type: "change" });
    });
    picker.querySelectorAll("button").find((button) => button.textContent === "Tidy")!.dispatchEvent({ type: "click" });
    await running;
  }

  it("writes tags and a summary from the results when changes apply without a review", async () => {
    const { app, plugin, record } = rig();
    const notes = ["a", "b"].map((name) => app.vault.seed(`Notes/${name}.md`, `Garden ${name}.`));
    await tidyFolder(plugin, folder(notes), OPTIONS);
    expect(getNoticeMessages()).toContain("2 notes are waiting for batch results. Progress is in Activity.");
    server.finish("msgbatch_1", () => succeeded(tagged));
    await plugin.batchRuns().check();
    for (const note of notes) {
      expect(await app.vault.read(note)).toContain("gardening");
      expect(await app.vault.read(note)).toContain("A garden note.");
    }
    expect(record()?.state).toBe("succeeded");
    expect(posts()).toBe(1);
    await tidyFolder(plugin, folder(notes), OPTIONS);
    expect(posts()).toBe(1);
    await tidyFolder(plugin, folder(notes), { ...OPTIONS, reprocess: true });
    expect(posts()).toBe(2);
  });

  it("keeps the results for a review when changes need one", async () => {
    const { app, plugin, record } = rig();
    const notes = ["a", "b"].map((name) => app.vault.seed(`Notes/${name}.md`, `Garden ${name}.`));
    await tidyFolder(plugin, folder(notes), { ...OPTIONS, autoApply: false });
    server.finish("msgbatch_1", () => succeeded(tagged));
    await plugin.batchRuns().check();
    expect(await app.vault.read(notes[0]!)).toBe("Garden a.");
    expect(record()?.recovery.map(({ label }) => label)).toEqual(["Review results", "Discard batch"]);
  });

  it("leaves a note untouched if it changes while the batch review is open", async () => {
    const { app, plugin, record } = rig();
    const notes = ["a", "b"].map((name) => app.vault.seed(`Notes/${name}.md`, `Garden ${name}.`));
    await tidyFolder(plugin, folder(notes), { ...OPTIONS, autoApply: false });
    server.finish("msgbatch_1", () => succeeded(tagged));
    const reviewing = plugin.batchRuns().recover(BATCH, "review-batch");
    await vi.waitFor(() => expect(modalButton("Apply selected")).toBeDefined());
    await app.vault.modify(notes[0]!, "A different body, from sync.");
    modalButton("Apply selected")!.dispatchEvent({ type: "click" });
    await vi.waitFor(() => expect(modalButton("Apply selected")).toBeDefined());
    modalButton("Apply selected")!.dispatchEvent({ type: "click" });
    await reviewing;
    expect(await app.vault.read(notes[0]!)).toBe("A different body, from sync.");
    expect(await app.vault.read(notes[1]!)).toContain("gardening");
    expect(record()).toMatchObject({ failed: 1, succeeded: 1 });
  });
});
