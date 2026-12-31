import { App, FakeElement, getLastOpenedModal, getNoticeMessages, Modal, parseYaml, TFolder } from "obsidian";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ActivityStore } from "../../src/activity/store";
import { NoteFlows } from "../../src/enrich/noteFlows";
import { ProviderRouter } from "../../src/providers/router";
import { UtilityUnavailableError } from "../../src/providers/endpointPolicy";
import { readFrontmatter, stripFrontmatter } from "../../src/markdown/frontmatter";
import { DEFAULT_SETTINGS } from "../../src/types";

afterEach(() => vi.restoreAllMocks());
const options = { rename: false, frontmatter: false, links: false, lint: true, autoApply: false };
const response = JSON.stringify({ complete: true, edits: [{ old_str: "teh plants", new_str: "the plants" }] });
function rig() {
  const app = new App();
  const file = app.vault.seed("Garden.md", "# Garden\n\nWater teh plants in the morning.\n\nNever water at night.\n");
  const settings = { ...structuredClone(DEFAULT_SETTINGS), apiKey: "audit-placeholder" };
  const router = new ProviderRouter(settings);
  vi.spyOn(router.anthropic, "complete").mockResolvedValue(response);
  vi.spyOn(router.anthropic, "stream").mockImplementation(async (_request, handlers) => { handlers.onText(response); handlers.onDone(response); });
  const activity = new ActivityStore();
  const flows = new NoteFlows({ app, settings: () => settings, router: () => router, activity: () => activity, ontology: () => null, batchRuns: () => ({ enabled: () => false, start: async () => ({ handled: new Map(), waiting: [], rest: [] }) }) });
  return { app, file, router, flows, activity, settings };
}
async function review(): Promise<FakeElement> {
  await vi.waitFor(() => expect((getLastOpenedModal()?.contentEl as unknown as FakeElement)?.querySelectorAll("button").map((button) => button.textContent), getNoticeMessages().join(" | ")).toContain("Apply selected"));
  return getLastOpenedModal()!.contentEl as unknown as FakeElement;
}
function choose(root: FakeElement, text: string): void {
  root.querySelectorAll("button").find((button) => button.textContent === text)!.dispatchEvent({ type: "click" });
}

describe("Tidy request to reviewed write", () => {
  it("uses the real router, parser and review to apply only selected prose edits", async () => {
    const r = rig();
    const before = await r.app.vault.read(r.file);
    const running = r.flows.enrichNoteFlow(r.file, options);
    const modal = await review();
    expect(await r.app.vault.read(r.file)).toBe(before);
    choose(modal, "Apply selected");
    await running;
    const after = await r.app.vault.read(r.file);
    expect(stripFrontmatter(after).trim()).toBe(before.replace("teh plants", "the plants").trim());
    expect(readFrontmatter(after, parseYaml)).toEqual({ tidied: ["lint"], tidied_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/) });
  });
  it("starts the step picker from the auto-apply setting and writes the edits without a review", async () => {
    const r = rig();
    r.settings.tidyAutoApply = true;
    const before = await r.app.vault.read(r.file);
    const running = r.flows.enrichNoteFlow(r.file);
    const picker = getLastOpenedModal()!.contentEl as unknown as FakeElement;
    const switches = picker.querySelectorAll('[role="switch"]');
    expect(switches.map((el) => [el.getAttribute("aria-label"), el.getAttribute("aria-checked")])).toEqual([
      ["Rename note", "true"], ["Tags & summary", "true"], ["Add wikilinks", "true"], ["Lint note", "true"], ["Reprocess completed steps", "false"], ["Apply without review", "true"],
    ]);
    for (const el of switches.slice(0, 3)) el.querySelector("input")!.dispatchEvent({ type: "change" });
    choose(picker, "Tidy");
    await running;
    expect(getLastOpenedModal()!.contentEl).toBe(picker);
    expect(await r.app.vault.read(r.file)).toContain(before.replace("teh plants", "the plants").trim());
    expect(getNoticeMessages()).toContain("Tidied Garden.");
  });

  it("starts a folder run on Enter after enabling auto-apply and writes both notes without further dialogs", async () => {
    const r = rig();
    const second = r.app.vault.seed("Garden 2.md", await r.app.vault.read(r.file));
    const folder = Object.assign(new TFolder("Notes"), { children: [r.file, second] });
    const running = r.flows.enrichFolderFlow(folder);
    const picker = getLastOpenedModal()!;
    const root = picker.contentEl as unknown as FakeElement;
    const switches = root.querySelectorAll('[role="switch"]');
    for (const el of switches.slice(0, 3)) el.querySelector("input")!.dispatchEvent({ type: "change" });
    const autoApply = switches.find((el) => el.getAttribute("aria-label") === "Apply without review")!;
    autoApply.querySelector("input")!.dispatchEvent({ type: "change" });
    root.children[0]!.dispatchEvent({ type: "keydown", key: "Enter", target: autoApply, preventDefault() {}, stopPropagation() {} });
    await running;
    expect(getLastOpenedModal()).toBe(picker);
    for (const file of [r.file, second]) {
      const content = await r.app.vault.read(file);
      expect(content).toContain("Water the plants");
      expect(readFrontmatter(content, parseYaml)).toMatchObject({ tidied: ["lint"], tidied_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/) });
    }
  });

  it("creates no review when lint returns an identical replacement", async () => {
    const r = rig();
    vi.spyOn(r.router.anthropic, "stream").mockImplementation(async (_request, handlers) => {
      const reply = JSON.stringify({ complete: true, edits: [{ old_str: "teh plants", new_str: "teh plants" }] });
      handlers.onText(reply);
      handlers.onDone(reply);
    });
    const before = await r.app.vault.read(r.file);
    const lastModal = getLastOpenedModal();
    await r.flows.enrichNoteFlow(r.file, options);
    const after = await r.app.vault.read(r.file);
    expect(getLastOpenedModal()).toBe(lastModal);
    expect(stripFrontmatter(after).trim()).toBe(before.trim());
    expect(readFrontmatter(after, parseYaml)?.tidied).toEqual(["lint"]);
    expect(r.activity.snapshot().records[0]?.state).toBe("succeeded");
  });

  it.each([false, true])("leaves concurrent edits eligible for lint when applying changes is %s", async (hasEdits) => {
    const r = rig();
    const before = await r.app.vault.read(r.file);
    const duringLint = before + "\nA newly added sentnce.\n";
    const stream = vi.spyOn(r.router.anthropic, "stream").mockImplementationOnce(async (_request, handlers) => {
      await r.app.vault.modify(r.file, duringLint);
      const reply = hasEdits ? response : JSON.stringify({ complete: true, edits: [] });
      handlers.onText(reply);
      handlers.onDone(reply);
    });
    const running = r.flows.enrichNoteFlow(r.file, options);
    if (hasEdits) choose(await review(), "Apply selected");
    await running;
    expect(await r.app.vault.read(r.file)).toBe(hasEdits ? duringLint.replace("teh plants", "the plants") : duringLint);

    stream.mockImplementationOnce(async (_request, handlers) => {
      const reply = JSON.stringify({ complete: true, edits: [{ old_str: "sentnce", new_str: "sentence" }] });
      handlers.onText(reply);
      handlers.onDone(reply);
    });
    await r.flows.enrichNoteFlow(r.file, { ...options, autoApply: true });
    const after = await r.app.vault.read(r.file);
    expect(after).toContain("A newly added sentence.");
    expect(readFrontmatter(after, parseYaml)?.tidied).toEqual(["lint"]);
  });

  it("skips a large folder of completed notes before reviewing duplicates", async () => {
    const r = rig();
    const content = "---\ntidied: [rename, frontmatter, links, lint]\ntidied_at: 2026-01-01T12:00:00.000Z\n---\nThe same archived body.";
    const files = Array.from({ length: 200 }, (_, index) => r.app.vault.seed(`Archive/Note ${index}.md`, content));
    const folder = Object.assign(new TFolder("Archive"), { children: files });
    const running = r.flows.enrichFolderFlow(folder);
    const picker = getLastOpenedModal()!;
    choose(picker.contentEl as unknown as FakeElement, "Tidy");
    await running;
    expect(getLastOpenedModal()).toBe(picker);
    expect(getNoticeMessages()).toContain("Skipped 200 notes already tidied.");
    for (const file of files) expect(await r.app.vault.read(file)).toBe(content);
  });

  it("shows no rename or properties diff when the suggested values already match the note", async () => {
    const r = rig();
    r.app.vault.seed("Garden schedule.md", "An existing note.");
    const note = r.app.vault.seed("Garden schedule 2.md", "---\ntags:\n  - gardening\nsummary: A garden note.\n---\nGarden body.");
    const reply = "TITLE: Garden schedule\nTAGS: gardening\nSUMMARY: A garden note.";
    vi.spyOn(r.router, "utilitySelection").mockResolvedValue({ provider: r.router.anthropic, model: "test-model" });
    vi.spyOn(r.router.anthropic, "stream").mockImplementation(async (_request, handlers) => {
      handlers.onText(reply);
      handlers.onDone(reply);
    });
    const lastModal = getLastOpenedModal();
    await r.flows.enrichNoteFlow(note, { ...options, rename: true, frontmatter: true, lint: false });
    expect(getLastOpenedModal()).toBe(lastModal);
    expect(note.path).toBe("Garden schedule 2.md");
    expect(readFrontmatter(await r.app.vault.read(note), parseYaml)).toMatchObject({ tags: ["gardening"], summary: "A garden note.", tidied: ["rename", "frontmatter"] });
  });
  it("keeps supported lint available when the selected metadata provider is unavailable", async () => {
    const r = rig();
    vi.spyOn(r.router, "utilitySelection").mockRejectedValue(new UtilityUnavailableError("Utility unavailable", { state: "unavailable-without-Claude", backend: "claude", endpoint: "https://api.anthropic.com", reason: "claude-unavailable" }));
    const running = r.flows.enrichNoteFlow(r.file, { ...options, frontmatter: true });
    const modal = await review();
    expect(modal.querySelectorAll("div").map((element) => element.textContent).join(" ")).toContain("Utility unavailable");
    choose(modal, "Apply selected");
    await running;
    expect(await r.app.vault.read(r.file)).toContain("the plants");
  });
  it("rejects provider truncation even if the received buffer looks like valid edits", async () => {
    const r = rig();
    const before = await r.app.vault.read(r.file);
    vi.spyOn(r.router.anthropic, "stream").mockImplementation(async (_request, handlers) => {
      handlers.onText(response); handlers.onTruncated?.(); handlers.onDone(response);
    });
    const opened = vi.spyOn(Modal.prototype, "open");
    await r.flows.enrichNoteFlow(r.file, options);
    expect(opened).not.toHaveBeenCalled();
    expect(await r.app.vault.read(r.file)).toBe(before);
    expect(getNoticeMessages().join(" ")).toContain("cut short");
  });

  it("writes nothing when review is cancelled or the plugin unloads during the request", async () => {
    const r = rig();
    const before = await r.app.vault.read(r.file);
    const running = r.flows.enrichNoteFlow(r.file, options);
    choose(await review(), "Cancel");
    await running;
    expect(await r.app.vault.read(r.file)).toBe(before);
    let release!: () => void;
    vi.spyOn(r.router.anthropic, "complete").mockImplementation(() => new Promise<string>((resolve) => { release = () => resolve(response); }));
    vi.spyOn(r.router.anthropic, "stream").mockImplementation(async (_request, handlers) => {
      await new Promise<void>((resolve) => { release = resolve; });
      handlers.onText(response); handlers.onDone(response);
    });
    const opened = vi.spyOn(Modal.prototype, "open");
    const pending = r.flows.enrichNoteFlow(r.file, options);
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    r.flows.dispose();
    release();
    await pending;
    expect(opened).not.toHaveBeenCalled();
    expect(await r.app.vault.read(r.file)).toBe(before);
  });

  it("closes real DiffModal, BatchDiffModal, and EnrichOptionsModal when disposed", async () => {
    // DiffModal via reviewLinkSuggestions
    {
      const r = rig();
      r.app.vault.seed("Atlas.md", "# Atlas");
      const doc = r.app.vault.seed("Doc.md", "We met Atlas today.");
      const pending = r.flows.reviewLinkSuggestions(doc);
      await vi.waitFor(() => expect((getLastOpenedModal()?.titleEl as unknown as FakeElement)?.textContent).toContain("Proposed edit"));
      const modal = getLastOpenedModal()!;
      expect(modal.closed).toBe(false);
      r.flows.dispose();
      expect(modal.closed).toBe(true);
      await pending;
      expect(await r.app.vault.read(doc)).toBe("We met Atlas today.");
    }

    // BatchDiffModal via reviewInboxLinkSuggestions
    {
      const r = rig();
      r.app.vault.seed("Atlas.md", "# Atlas");
      const clip = r.app.vault.seed("Clippings/Clip.md", "Atlas is mentioned.");
      const pending = r.flows.reviewInboxLinkSuggestions([clip]);
      await vi.waitFor(() => expect((getLastOpenedModal()?.titleEl as unknown as FakeElement)?.textContent).toContain("Review suggested links"));
      const modal = getLastOpenedModal()!;
      expect(modal.closed).toBe(false);
      r.flows.dispose();
      expect(modal.closed).toBe(true);
      await expect(pending).resolves.toBeNull();
      expect(await r.app.vault.read(clip)).toBe("Atlas is mentioned.");
    }

    // EnrichOptionsModal via enrichFolderFlow
    {
      const r = rig();
      const folder = Object.assign(new TFolder("Notes"), { children: [r.file] });
      const pending = r.flows.enrichFolderFlow(folder);
      await vi.waitFor(() => expect((getLastOpenedModal()?.titleEl as unknown as FakeElement)?.textContent).toContain("Tidy note"));
      const modal = getLastOpenedModal()!;
      expect(modal.closed).toBe(false);
      r.flows.dispose();
      expect(modal.closed).toBe(true);
      await pending;
    }
  });

  it("halts enrichFolderFlow across remaining notes when disposed during the first note review", async () => {
    const r = rig();
    const second = r.app.vault.seed("Second.md", "# Second\n\nWater teh plants again.\n");
    const readSpy = vi.spyOn(r.app.vault, "cachedRead");
    const folder = Object.assign(new TFolder("Notes"), { children: [r.file, second] });
    const pending = r.flows.enrichFolderFlow(folder);
    await vi.waitFor(() => expect((getLastOpenedModal()?.titleEl as unknown as FakeElement)?.textContent).toContain("Tidy 2 notes"));
    const picker = getLastOpenedModal()!.contentEl as unknown as FakeElement;
    const switches = picker.querySelectorAll('[role="switch"]');
    for (const el of switches.slice(0, 3)) el.querySelector("input")!.dispatchEvent({ type: "change" });
    choose(picker, "Tidy");
    await review();
    const reviewModal = getLastOpenedModal()!;
    const readsAtDispose = readSpy.mock.calls.length;
    r.flows.dispose();
    expect(reviewModal.closed).toBe(true);
    await pending;
    expect(readSpy.mock.calls.slice(readsAtDispose).map(([file]) => file.path)).not.toContain("Second.md");
    expect(r.router.anthropic.stream).toHaveBeenCalledTimes(1);
    expect(await r.app.vault.read(r.file)).toContain("teh plants");
    expect(await r.app.vault.read(second)).toContain("teh plants");
  });

  it("clears the Stop action on the Activity card when Tidy fails", async () => {
    const r = rig();
    vi.spyOn(r.router.anthropic, "stream").mockImplementation(async (_request, handlers) => {
      handlers.onText("not valid json");
      handlers.onDone("not valid json");
    });

    await r.flows.enrichNoteFlow(r.file, options);

    const record = r.activity.snapshot().records[0];
    expect(record).toMatchObject({ state: "needs-attention", recovery: [] });
    expect(record?.technicalDetails).toContain("copyedit reply was incomplete");
  });
});
