import { describe, expect, it, vi } from "vitest";
import { App, FakeElement, WorkspaceLeaf } from "obsidian";
import { InboxView } from "../../src/view/InboxView";
import { buildPlugin } from "../fakes/plugin";

const settle = async (turns = 24): Promise<void> => {
  for (let turn = 0; turn < turns; turn++) await Promise.resolve();
};

function harness(clipperSetupNeeded = true, overrides: Record<string, unknown> = {}) {
  const app = new App();
  const organizeClippings = vi.fn(async () => undefined);
  const triageClippingsWithPicker = vi.fn(async () => undefined);
  const plugin = buildPlugin({
    settings: { sourceCaptureEnabled: true, sourceInboxFolder: "Clippings", clipOrganizedFolder: "Library" },
    utilityRouting: () => ({ backendLabel: () => "Claude" }),
    noteFlows: () => ({ linkCandidates: () => [] }),
    organizeClippings,
    triageClippingsWithPicker,
    clipperSetup: () => ({ setupNeeded: () => clipperSetupNeeded }),
    ...overrides,
  }, app);
  return { app, view: new InboxView(new WorkspaceLeaf(app), plugin), organizeClippings, triageClippingsWithPicker, activity: plugin.activity };
}

const html = (view: InboxView): string => {
  const walk = (element: FakeElement): string => element.textContent + element.children.map(walk).join(" ");
  return walk(view.contentEl as unknown as FakeElement);
};

describe("Inbox typed clips", () => {
  it("shows auto-typed clips instead of claiming nothing was clipped", async () => {
    const { app, view } = harness();
    app.vault.seed("Clippings/Hugging Face.md", "Body", { mtime: 1, frontmatter: { source_enriched: true, type: "article" } });
    app.vault.seed("Clippings/Qwen.md", "Body", { mtime: 2, frontmatter: { source_enriched: true, type: "video" } });

    await view.render();
    await settle();

    const rendered = html(view);
    expect(rendered).toContain("Qwen");
    expect(rendered).toContain("Hugging Face");
    expect(rendered).not.toContain("Clip something and it'll show up here");
    const count = (view.contentEl as unknown as FakeElement).querySelector(".cc-inbox-typed-count");
    expect(count?.textContent).toBe("2 enriched");
    expect(count?.getAttribute("aria-live")).toBe("polite");
  });

  it("shows typed clips alongside a pending queue", async () => {
    const { app, view } = harness();
    app.vault.seed("Clippings/typed.md", "Body", { mtime: 2, frontmatter: { source_enriched: true, type: "article" } });
    app.vault.seed("Clippings/pending.md", "Body", { mtime: 3 });

    await view.render();
    await settle();

    expect((view.contentEl as unknown as FakeElement).querySelector(".cc-inbox-count")?.textContent).toBe("1 to type");
    expect((view.contentEl as unknown as FakeElement).querySelector(".cc-inbox-typed-count")?.textContent).toBe("1 enriched");
  });

  it("offers Organize into folders for enriched clips and runs the organizer", async () => {
    const { app, view, organizeClippings } = harness();
    app.vault.seed("Clippings/a.md", "Body", { mtime: 1, frontmatter: { source_enriched: true, type: "article" } });

    await view.render();
    await settle();

    const root = view.contentEl as unknown as FakeElement;
    expect(root.querySelector(".cc-inbox-typed")?.querySelector(".cc-eyebrow")?.textContent).toBe("ENRICHED");
    const organize = root.querySelector(".cc-inbox-organize");
    expect(organize?.textContent).toBe("Organize into folders");
    organize?.dispatchEvent({ type: "click" });
    expect(organizeClippings).toHaveBeenCalledTimes(1);
  });

  it("keeps Find research themes reachable when only the organized folder holds enriched clips", async () => {
    const { app, view, triageClippingsWithPicker } = harness();
    app.vault.seed("Library/ai/a.md", "Body", { mtime: 1, frontmatter: { source_enriched: true, type: "article" } });

    await view.render();
    await settle();

    const root = view.contentEl as unknown as FakeElement;
    expect(root.querySelector(".cc-inbox-themes")?.querySelector(".cc-eyebrow")?.textContent).toBe("RESEARCH THEMES");
    const run = root.querySelector(".cc-inbox-themes-run");
    expect(run?.textContent).toBe("Find research themes…");
    run?.dispatchEvent({ type: "click" });
    expect(triageClippingsWithPicker).toHaveBeenCalledTimes(1);
  });

  it("hides research themes when only the board and raw clips exist", async () => {
    const { app, view } = harness();
    app.vault.seed("Clippings/Triage.md", "Board", { mtime: 1, frontmatter: { source_enriched: true, type: "triage" } });
    app.vault.seed("Clippings/raw.md", "Body", { mtime: 2 });

    await view.render();
    await settle();

    expect((view.contentEl as unknown as FakeElement).querySelector(".cc-inbox-themes")).toBeNull();
  });

  it("disables Find research themes during a batch", async () => {
    const { app, view } = harness();
    app.vault.seed("Clippings/a.md", "Body", { mtime: 1, frontmatter: { source_enriched: true, type: "article" } });
    (view as unknown as { batchOperation: "enrich" | "link" | null }).batchOperation = "enrich";

    await view.render();
    await settle();

    expect((view.contentEl as unknown as FakeElement).querySelector(".cc-inbox-themes-run")?.disabled).toBe(true);
  });

  it("counts every enriched clip but lists the ten newest", async () => {
    const { app, view } = harness();
    for (let i = 0; i < 12; i++) app.vault.seed(`Clippings/c${i}.md`, "Body", { mtime: i, frontmatter: { source_enriched: true, type: "article" } });

    await view.render();
    await settle();

    const root = view.contentEl as unknown as FakeElement;
    expect(root.querySelector(".cc-inbox-typed-count")?.textContent).toBe("12 enriched");
    expect(root.querySelector(".cc-inbox-typed")?.querySelectorAll(".cc-inbox-row")).toHaveLength(10);
  });

  it("keeps the clip-something copy when the inbox is genuinely empty", async () => {
    const { view } = harness();

    await view.render();
    await settle();

    expect(html(view)).toContain("Clip something and it'll show up here");
  });

  it("offers Web Clipper setup at inbox zero only until a template is verified", async () => {
    const pending = harness(true);
    await pending.view.onOpen();
    expect(html(pending.view)).toContain("Set up Web Clipper");
    const verified = harness(false);
    await verified.view.onOpen();
    expect(html(verified.view)).not.toContain("Set up Web Clipper");
  });
});


describe("Inbox enrichment across views", () => {
  it("shows a new clip at a previously enriched path as ready", async () => {
    const enrichInboxItem = vi.fn(async () => ({ status: "enriched" }));
    const { app, view, activity } = harness(false, {
      views: () => ({ enrichInboxItem }),
      semantic: () => ({ suspendReindex: () => () => {} }),
    });
    const path = "Clippings/Clip.md";
    const original = app.vault.seed(path, "Original clip.");
    await view.onOpen();
    try {
      const root = view.contentEl as unknown as FakeElement;
      root.querySelector(".cc-inbox-enrich-all")?.dispatchEvent({ type: "click" });
      await vi.waitFor(() => expect(root.querySelector(".cc-inbox-typed-count")?.textContent).toBe("1 enriched"));
      await app.fileManager.renameFile(original, "Library/Clip.md");
      app.vault.trigger("rename", original, path);
      app.vault.seed(path, "New clip.");
      await view.render();

      expect(root.querySelector(".cc-inbox-enrichment-status")?.textContent).toBe("Ready");
      expect(enrichInboxItem).toHaveBeenCalledOnce();
    } finally {
      await view.onClose();
      activity.dispose();
    }
  });

  it("shows a shared running batch and disables conflicting controls", async () => {
    const { app, view, activity } = harness();
    app.vault.seed("Clippings/Pending.md", "Body");
    app.vault.seed("Clippings/Typed.md", "Body", { frontmatter: { source_enriched: true, type: "article" } });
    activity.start({ id: "source-enrichment:inbox-batch", kind: "source-enrichment", title: "Enriching Inbox", total: 2 });
    activity.update("source-enrichment:inbox-batch", { currentItem: "Clippings/Pending.md" });
    await view.render();
    const root = view.contentEl as unknown as FakeElement;
    expect(root.querySelector(".cc-inbox-operation-running")?.textContent).toContain("Enriching");
    for (const selector of [".cc-inbox-enrich-all", ".cc-inbox-enrich", ".cc-inbox-organize", ".cc-inbox-themes-run"]) {
      expect(root.querySelector(selector)?.disabled).toBe(true);
    }
    expect(root.querySelector(".cc-inbox-enrichment-running")?.textContent).toBe("Enriching…");
  });

  it("rejects a stale batch handler before overwriting another view's progress", async () => {
    const { view, activity } = harness();
    const id = activity.start({ id: "source-enrichment:inbox-batch", kind: "source-enrichment", title: "Enriching Inbox", total: 3 });
    activity.update(id, { completed: 1, succeeded: 1, currentItem: "Clippings/Second.md" });
    await (view as unknown as { enrichAll(items: []): Promise<void> }).enrichAll([]);
    expect(activity.snapshot().records.find(record => record.id === id)).toMatchObject({ state: "running", total: 3, completed: 1, succeeded: 1, currentItem: "Clippings/Second.md" });
  });

  it("refreshes a reopened view when a shared batch finishes and retains its failures", async () => {
    const { app, view, activity } = harness();
    app.vault.seed("Clippings/Failed.md", "Body");
    const id = activity.start({ id: "source-enrichment:inbox-batch", kind: "source-enrichment", title: "Enriching Inbox", total: 2 });
    await view.onOpen();
    try {
      activity.fail(id, { completed: 2, succeeded: 1, failed: 1, details: [{ key: "Clippings/Failed.md", label: "Clippings/Failed.md", message: "Invalid YAML properties", state: "error" }] });
      await vi.waitFor(() => {
        const root = view.contentEl as unknown as FakeElement;
        expect(root.querySelector(".cc-inbox-operation-error")?.textContent).toContain("needs attention");
        expect(root.querySelector(".cc-inbox-enrichment-error")?.textContent).toContain("Invalid YAML properties");
        expect(root.querySelector(".cc-inbox-enrich-all")?.disabled).toBe(false);
      });
    } finally { await view.onClose(); }
  });
});
