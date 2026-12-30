import { describe, it, expect } from "vitest";
import { inboxItems, typedInboxItems, type InboxFileEntry } from "../../src/sources/inbox";

const entry = (path: string, frontmatter?: Record<string, unknown>, mtime?: number): InboxFileEntry => {
  const name = path.split("/").pop() ?? path;
  const dot = name.lastIndexOf(".");
  return { path, basename: dot > 0 ? name.slice(0, dot) : name, ext: dot > 0 ? name.slice(dot + 1) : "", frontmatter, mtime };
};

describe("inboxItems", () => {
  it("lists unenriched markdown clips with a detected type", () => {
    const items = inboxItems(
      [
        entry("Clippings/a.md", { source: "https://example.com/p" }),
        entry("Clippings/v.md", { source: "https://www.youtube.com/watch?v=1" }),
        entry("Clippings/t.md", { type: "video", source: "https://example.com/other" }),
      ],
      "Clippings",
    );
    expect(items.map((i) => [i.basename, i.type])).toEqual([
      ["a", "article"],
      ["t", "video"], // stamped type beats the URL
      ["v", "video"],
    ]);
  });

  it("skips enriched markdown notes", () => {
    const items = inboxItems([entry("Clippings/a.md", { source_enriched: true }), entry("Clippings/b.md", {})], "Clippings");
    expect(items.map((i) => i.basename)).toEqual(["b"]);
  });

  it("treats a csv as pending until its sidecar exists", () => {
    const entries = [entry("Clippings/sales.csv"), entry("Clippings/sales-note.md", { source_enriched: true, asset: "Clippings/sales.csv" })];
    expect(inboxItems(entries, "Clippings")).toEqual([]);
    expect(inboxItems([entry("Clippings/sales.csv")], "Clippings").map((i) => i.type)).toEqual(["dataset"]);
  });

  it("ignores files outside the inbox and unsupported extensions", () => {
    const items = inboxItems(
      [entry("Notes/a.md"), entry("Clippings/img.png"), entry("Clippings/a.md")],
      "Clippings",
    );
    expect(items.map((i) => i.path)).toEqual(["Clippings/a.md"]);
  });

  it("handles a trailing slash and an empty inbox setting", () => {
    expect(inboxItems([entry("Clippings/a.md")], "Clippings/").map((i) => i.basename)).toEqual(["a"]);
    expect(inboxItems([entry("a.md")], "")).toEqual([]);
  });

  it("treats missing frontmatter as a pending article", () => {
    expect(inboxItems([entry("Clippings/raw.md")], "Clippings").map((i) => i.type)).toEqual(["article"]);
  });
});

describe("typedInboxItems", () => {
  it("indicates which enriched YouTube clips still need a transcript summary", () => {
    const clip = { source_enriched: true, type: "video", source: "https://youtu.be/abc123XYZ00" };
    const items = typedInboxItems([
      entry("Clippings/unavailable.md", clip),
      entry("Clippings/analyzed.md", { ...clip, transcript_summary: "Wind drives waves." }),
      entry("Clippings/other.md", { ...clip, source: "https://example.com/video" }),
    ], "Clippings");
    expect(items.filter((item) => item.needsTranscript).map((item) => item.basename)).toEqual(["unavailable"]);
  });

  it("lists enriched clips newest first so auto-typed captures stay visible", () => {
    const items = typedInboxItems(
      [
        entry("Clippings/old.md", { source_enriched: true, type: "article" }, 10),
        entry("Clippings/new.md", { source_enriched: true, type: "video" }, 20),
        entry("Clippings/pending.md", {}, 30),
      ],
      "Clippings",
    );
    expect(items.map((i) => [i.basename, i.type])).toEqual([["new", "video"], ["old", "article"]]);
  });

  it("returns every enriched inbox clip, ignoring notes outside the inbox", () => {
    const entries = [
      entry("Notes/elsewhere.md", { source_enriched: true }, 99),
      ...Array.from({ length: 12 }, (_, i) => entry(`Clippings/c${i}.md`, { source_enriched: true }, i)),
    ];
    expect(typedInboxItems(entries, "Clippings")).toHaveLength(12);
    expect(typedInboxItems(entries, "").length).toBe(0);
  });

  it("excludes clips already organized into a folder nested in the inbox", () => {
    const entries = [
      entry("Clippings/loose.md", { source_enriched: true }, 1),
      entry("Clippings/Library/AI/filed.md", { source_enriched: true }, 2),
    ];
    expect(typedInboxItems(entries, "Clippings", "Clippings/Library").map((i) => i.basename)).toEqual(["loose"]);
  });
});
