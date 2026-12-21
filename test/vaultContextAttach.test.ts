import { describe, it, expect, vi } from "vitest";
import { App } from "obsidian";
import { CITATION_RULE, gatherContext } from "../src/context/vaultContext";
import { DEFAULT_SETTINGS } from "../src/types";

const NO_TOGGLES = { activeNote: false, selection: false, linkedNotes: false, searchVault: false };

function app(): App {
  const a = new App();
  a.vault.seed("DB/Tracker.base", "views:\n  - type: table\n");
  a.workspace = { getActiveViewOfType: () => null, getActiveFile: () => null } as never;
  return a;
}

function setActive(a: App, path: string, selection?: string): void {
  const file = a.vault.getAbstractFileByPath(path);
  const view = selection !== undefined ? { file, editor: { getSelection: () => selection } } : null;
  a.workspace = { getActiveViewOfType: () => view, getActiveFile: () => file } as never;
}

const count = (text: string, needle: string): number => text.split(needle).length - 1;

describe("gatherContext — attached .base path", () => {
  it("reads a .base file's content into the context text", async () => {
    const ctx = await gatherContext(app(), DEFAULT_SETTINGS, NO_TOGGLES, "q", undefined, [{ path: "DB/Tracker.base", kind: "note" }]);
    expect(ctx.text).toContain("Attached: DB/Tracker.base");
    expect(ctx.text).toContain("views:\n  - type: table");
    expect(ctx.sources).toEqual(["1 attached"]);
  });
});

describe("gatherContext — deduplication across active, prepared, and @-attached notes", () => {
  it("skips an attached note that is already included as the active note before calling cachedRead", async () => {
    const a = app();
    a.vault.seed("Notes/Active.md", "ACTIVE BODY");
    setActive(a, "Notes/Active.md");
    const readSpy = vi.spyOn(a.vault, "cachedRead");

    const ctx = await gatherContext(
      a,
      DEFAULT_SETTINGS,
      { ...NO_TOGGLES, activeNote: true },
      "q",
      undefined,
      [{ path: "Notes/Active.md", kind: "note" }],
    );

    expect(count(ctx.text, "ACTIVE BODY")).toBe(1);
    expect(ctx.text).toContain("### Current note: Notes/Active.md");
    expect(ctx.text).not.toContain("### Attached: Notes/Active.md");
    expect(ctx.sources).toEqual(["active note: Notes/Active.md"]);
    expect(readSpy).toHaveBeenCalledTimes(1);
  });

  it("skips prepared notes that duplicate the active note", async () => {
    const a = app();
    a.vault.seed("Notes/Active.md", "ACTIVE BODY");
    setActive(a, "Notes/Active.md");

    const ctx = await gatherContext(
      a,
      DEFAULT_SETTINGS,
      { ...NO_TOGGLES, activeNote: true },
      "q",
      undefined,
      [],
      [],
      undefined,
      undefined,
      [{ path: "Notes/Active.md", content: "PREPARED ACTIVE BODY" }],
    );

    expect(count(ctx.text, "ACTIVE BODY")).toBe(1);
    expect(ctx.text).not.toContain("PREPARED ACTIVE BODY");
    expect(ctx.text).not.toContain("### Attached: Notes/Active.md");
    expect(ctx.sources).toEqual(["active note: Notes/Active.md"]);
  });

  it("skips attachedPaths already covered by preparedNotes before calling cachedRead", async () => {
    const a = app();
    a.vault.seed("Notes/Shared.md", "VAULT SHARED");
    a.vault.seed("Notes/Other.md", "OTHER BODY");
    const readSpy = vi.spyOn(a.vault, "cachedRead");

    const ctx = await gatherContext(
      a,
      DEFAULT_SETTINGS,
      NO_TOGGLES,
      "q",
      undefined,
      [
        { path: "Notes/Shared.md", kind: "note" },
        { path: "Notes/Other.md", kind: "note" },
      ],
      [],
      undefined,
      undefined,
      [
        { path: "Notes/Shared.md", content: "PREPARED SHARED" },
        { path: "Notes/Shared.md", content: "PREPARED SHARED DUPLICATE" },
      ],
    );

    expect(count(ctx.text, "### Attached: Notes/Shared.md")).toBe(1);
    expect(ctx.text).toContain("PREPARED SHARED");
    expect(ctx.text).not.toContain("VAULT SHARED");
    expect(ctx.text).not.toContain("PREPARED SHARED DUPLICATE");
    expect(ctx.text).toContain("### Attached: Notes/Other.md\nOTHER BODY");
    expect(ctx.sources).toEqual(["2 attached"]);
    expect(readSpy.mock.calls.map(([file]) => file.path)).toEqual(["Notes/Other.md"]);
  });

  it("deduplicates overlapping folder and file attachments in either order without re-reading", async () => {
    const a = app();
    a.vault.seed("Docs/A.md", "DOC A");
    a.vault.seed("Docs/B.md", "DOC B");
    const readSpy = vi.spyOn(a.vault, "cachedRead");

    const folderFirst = await gatherContext(
      a,
      DEFAULT_SETTINGS,
      NO_TOGGLES,
      "q",
      undefined,
      [
        { path: "Docs", kind: "folder" },
        { path: "Docs/A.md", kind: "note" },
        { path: "Docs/B.md", kind: "note" },
      ],
    );

    expect(count(folderFirst.text, "DOC A")).toBe(1);
    expect(count(folderFirst.text, "DOC B")).toBe(1);
    expect(folderFirst.sources).toEqual(["2 attached"]);
    expect(readSpy).toHaveBeenCalledTimes(2);

    readSpy.mockClear();
    const fileFirst = await gatherContext(
      a,
      DEFAULT_SETTINGS,
      NO_TOGGLES,
      "q",
      undefined,
      [
        { path: "Docs/A.md", kind: "note" },
        { path: "Docs", kind: "folder" },
      ],
    );

    expect(count(fileFirst.text, "DOC A")).toBe(1);
    expect(count(fileFirst.text, "DOC B")).toBe(1);
    expect(fileFirst.sources).toEqual(["2 attached"]);
    expect(readSpy).toHaveBeenCalledTimes(2);
  });

  it("does not waste prompt budget on duplicate overlapping notes", async () => {
    const a = app();
    a.vault.seed("Notes/Active.md", "A".repeat(400));
    a.vault.seed("Notes/Second.md", "B".repeat(400));
    setActive(a, "Notes/Active.md");

    const ctx = await gatherContext(
      a,
      { ...DEFAULT_SETTINGS, contextCharBudget: 950 },
      { ...NO_TOGGLES, activeNote: true },
      "q",
      undefined,
      [
        { path: "Notes/Active.md", kind: "note" },
        { path: "Notes/Second.md", kind: "note" },
      ],
    );

    expect(count(ctx.text, "A".repeat(400))).toBe(1);
    expect(ctx.text).toContain("B".repeat(400));
    expect(ctx.text).not.toContain("…[truncated]");
  });

  it("allows explicit @-attachment of the active note when toggles.activeNote is false without letting automatic search pull it", async () => {
    const a = app();
    a.vault.seed("Notes/Active.md", "quasar telemetry active body");
    setActive(a, "Notes/Active.md");
    const semantic = async () => [{ path: "Notes/Active.md", text: "semantic active hit" }];

    const explicit = await gatherContext(
      a,
      DEFAULT_SETTINGS,
      { ...NO_TOGGLES, searchVault: true },
      "quasar telemetry",
      semantic,
      [{ path: "Notes/Active.md", kind: "note" }],
    );

    expect(count(explicit.text, "quasar telemetry active body")).toBe(1);
    expect(explicit.text).toContain("### Attached: Notes/Active.md");
    expect(explicit.text).not.toContain("### Search match: Notes/Active.md");
    expect(explicit.sources).toEqual(["1 attached"]);

    const automaticOnly = await gatherContext(
      a,
      DEFAULT_SETTINGS,
      { ...NO_TOGGLES, searchVault: true },
      "quasar telemetry",
      semantic,
    );

    expect(automaticOnly.text).toBe("");
    expect(automaticOnly.sources).toEqual([]);
  });

  it("skips linked notes and search matches already included via explicit attachment", async () => {
    const a = app();
    a.vault.seed("Notes/Home.md", "HOME");
    a.vault.seed("Notes/Target.md", "TARGET quasar content");
    a.metadataCache.resolvedLinks = { "Notes/Home.md": { "Notes/Target.md": 1 } };
    setActive(a, "Notes/Home.md");
    const readSpy = vi.spyOn(a.vault, "cachedRead");

    const linkedCtx = await gatherContext(
      a,
      DEFAULT_SETTINGS,
      { activeNote: false, selection: false, linkedNotes: true, searchVault: false },
      "quasar",
      undefined,
      [{ path: "Notes/Target.md", kind: "note" }],
    );
    expect(count(linkedCtx.text, "Notes/Target.md")).toBe(1);
    expect(linkedCtx.text).toContain("### Attached: Notes/Target.md");
    expect(linkedCtx.text).not.toContain("### Linked note: Notes/Target.md");
    expect(linkedCtx.sources).toEqual(["1 attached"]);
    expect(readSpy).toHaveBeenCalledTimes(1);

    const searchCtx = await gatherContext(
      a,
      DEFAULT_SETTINGS,
      { activeNote: false, selection: false, linkedNotes: true, searchVault: true },
      "quasar",
      async () => [{ path: "Notes/Target.md", text: "TARGET quasar snippet" }],
      [{ path: "Notes/Target.md", kind: "note" }],
    );
    expect(count(searchCtx.text, "Notes/Target.md")).toBe(1);
    expect(searchCtx.text).toContain("### Attached: Notes/Target.md");
    expect(searchCtx.text).not.toContain("### Linked note: Notes/Target.md");
    expect(searchCtx.text).not.toContain("### Search match: Notes/Target.md");
    expect(searchCtx.sources).toEqual(["1 attached"]);
  });
});

describe("gatherContext — selection budget clamping", () => {
  it("skips selection when contextCharBudget is zero instead of emitting an empty block", async () => {
    const a = app();
    a.vault.seed("Notes/Active.md", "ACTIVE BODY");
    setActive(a, "Notes/Active.md", "selected text");

    const ctx = await gatherContext(
      a,
      { ...DEFAULT_SETTINGS, contextCharBudget: 0 },
      { ...NO_TOGGLES, selection: true, activeNote: true },
      "q",
    );

    expect(ctx).toEqual({ text: "", sources: [] });
  });

  it("clips an oversized selection to the budget and prevents subsequent blocks or citations", async () => {
    const a = app();
    a.vault.seed("Notes/Active.md", "ACTIVE BODY");
    setActive(a, "Notes/Active.md", "S".repeat(500));
    const readSpy = vi.spyOn(a.vault, "cachedRead");

    const ctx = await gatherContext(
      a,
      { ...DEFAULT_SETTINGS, contextCharBudget: 120 },
      { ...NO_TOGGLES, selection: true, activeNote: true },
      "q",
      undefined,
      [{ path: "DB/Tracker.base", kind: "note" }],
    );

    expect(ctx.text).toContain('### Selected text from "Active"');
    expect(ctx.text).toContain("…[truncated]");
    expect(ctx.text).not.toContain("ACTIVE BODY");
    expect(ctx.text).not.toContain("Tracker.base");
    expect(ctx.text).not.toContain(CITATION_RULE);
    expect(ctx.sources).toEqual(["selection: Notes/Active.md"]);
    expect(readSpy).not.toHaveBeenCalled();
  });
});
