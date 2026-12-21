import { describe, expect, it } from "vitest";
import { describeFilter, hitMetadata, matchesSearchFilter, normalizeProjectRef, parseSearchFilter } from "../../src/context/searchFilter";
import { sourceFrontmatter } from "../../src/sources/sourceNote";
import { mergeSourceMarkdown, sourceProperties } from "../../src/sources/frontmatterMerge";

describe("parseSearchFilter", () => {
  it("returns null when no filter is set and strips a leading # from tag", () => {
    expect(parseSearchFilter({ query: "x" })).toBeNull();
    expect(parseSearchFilter({ type: "  ", project: "" })).toBeNull();
    expect(parseSearchFilter({ type: "research-evidence", tag: "#ml" })).toEqual({ type: "research-evidence", tag: "ml" });
  });
});

describe("normalizeProjectRef", () => {
  it("strips wikilink brackets, alias and .md, lowercases", () => {
    expect(normalizeProjectRef("[[Research/Alpha/Project.md]]")).toBe("research/alpha/project");
    expect(normalizeProjectRef("[[Research/Alpha/Project|Alpha]]")).toBe("research/alpha/project");
    expect(normalizeProjectRef("Alpha")).toBe("alpha");
    expect(normalizeProjectRef("[[Research/Alpha/Project#Scope]]")).toBe("research/alpha/project");
    expect(normalizeProjectRef("[[Research/Alpha/Project.md|Alpha]]")).toBe("research/alpha/project");
  });
});

describe("matchesSearchFilter", () => {
  const alpha = { type: "research-evidence", project: "[[Research/Alpha/Project.md]]" };
  const beta = { type: "research-evidence", project: "[[Research/Beta/Project.md]]" };
  it("matches type exactly", () => {
    expect(matchesSearchFilter(alpha, [], { type: "research-evidence" })).toBe(true);
    expect(matchesSearchFilter(alpha, [], { type: "Research-Evidence" })).toBe(false);
    expect(matchesSearchFilter(undefined, [], { type: "research-evidence" })).toBe(false);
  });
  it("matches project by full path or path suffix, never another project's Project.md", () => {
    expect(matchesSearchFilter(alpha, [], { project: "Research/Alpha/Project.md" })).toBe(true);
    expect(matchesSearchFilter(alpha, [], { project: "Alpha/Project" })).toBe(true);
    expect(matchesSearchFilter(beta, [], { project: "Alpha/Project" })).toBe(false);
    expect(matchesSearchFilter({ project: "Alpha" }, [], { project: "alpha" })).toBe(true);
    expect(matchesSearchFilter({ project: ["[[A]]"] }, [], { project: "A" })).toBe(true);
  });
  it("matches the bare project name (folder), not just the full Project.md path", () => {
    expect(matchesSearchFilter(alpha, [], { project: "Alpha" })).toBe(true);
    expect(matchesSearchFilter(alpha, [], { project: "Research/Alpha" })).toBe(true);
    expect(matchesSearchFilter(beta, [], { project: "Alpha" })).toBe(false);
    expect(matchesSearchFilter(beta, [], { project: "Research/Alpha" })).toBe(false);
    expect(matchesSearchFilter(alpha, [], { project: "Alpha/Project" })).toBe(true);
    expect(matchesSearchFilter(alpha, [], { project: "lpha" })).toBe(false);
  });
  it("matches list-valued type/project by any element, including nested arrays", () => {
    expect(matchesSearchFilter({ project: ["[[Research/Alpha/Project.md]]", "[[X]]"] }, [], { project: "Alpha/Project" })).toBe(true);
    expect(matchesSearchFilter({ project: [["Alpha"]] }, [], { project: "Alpha" })).toBe(true);
    expect(matchesSearchFilter({ type: ["note", "research-evidence"] }, [], { type: "research-evidence" })).toBe(true);
  });
  it("matches a tag exactly or as a nested parent", () => {
    expect(matchesSearchFilter(undefined, ["#ml/vision"], { tag: "ml" })).toBe(true);
    expect(matchesSearchFilter(undefined, ["#ml"], { tag: "ML" })).toBe(true);
    expect(matchesSearchFilter(undefined, ["#mlops"], { tag: "ml" })).toBe(false);
  });
  it("requires every set field", () => {
    expect(matchesSearchFilter(alpha, ["#x"], { type: "research-evidence", tag: "y" })).toBe(false);
  });
  it("matches a declared subtype through lineageOf, by any element of a list-valued type", () => {
    const lineageOf = (t: string): readonly string[] | undefined => (t === "article" ? ["article", "source", "entity"] : undefined);
    expect(matchesSearchFilter({ type: "article" }, [], { type: "source" }, lineageOf)).toBe(true);
    expect(matchesSearchFilter({ type: ["note", "article"] }, [], { type: "source" }, lineageOf)).toBe(true);
    expect(matchesSearchFilter({ type: "source" }, [], { type: "article" }, lineageOf)).toBe(false);
    expect(matchesSearchFilter({ type: "memo" }, [], { type: "source" }, lineageOf)).toBe(false);
    expect(matchesSearchFilter({ type: "article" }, [], { type: "Source" }, lineageOf)).toBe(false);
    expect(matchesSearchFilter({ type: "article" }, [], { type: "source" })).toBe(false);
  });
});

describe("hitMetadata / describeFilter", () => {
  it("prints only present provenance fields in fixed order", () => {
    expect(hitMetadata({ url: "https://x.test", type: "research-source", title: "T", review_state: "reviewed" })).toBe("type: research-source · review_state: reviewed · url: https://x.test");
    expect(hitMetadata({ title: "only" })).toBe("");
    expect(hitMetadata(undefined)).toBe("");
  });
  it("collapses multi-line values and joins list-valued fields", () => {
    expect(hitMetadata({ url: "https://a\nb" })).toBe("url: https://a b");
    expect(hitMetadata({ project: ["[[A]]", "[[B]]"] })).toBe("project: [[A]], [[B]]");
  });
  it("names active filters", () => {
    expect(describeFilter({ type: "evidence", tag: "ml" })).toBe("type: evidence, tag: ml");
    expect(describeFilter({ curation_status: "inbox" })).toBe("curation_status: inbox");
  });
});

describe("curation_status metadata & filtering (PR-5.3)", () => {
  it("parses only valid curation_status values case-insensitively", () => {
    expect(parseSearchFilter({ curation_status: " INBOX " })).toEqual({ curation_status: "inbox" });
    expect(parseSearchFilter({ curation_status: "Promoted" })).toEqual({ curation_status: "promoted" });
    expect(parseSearchFilter({ curation_status: "rejected" })).toEqual({ curation_status: "rejected" });
    expect(parseSearchFilter({ curation_status: "archived" })).toBeNull();
  });

  it("matches curation_status case-insensitively and excludes legacy notes only when explicitly filtered", () => {
    const legacy = { type: "article" };
    const inbox = { type: "article", curation_status: "inbox" };
    const promoted = { type: "article", curation_status: "Promoted" };

    expect(matchesSearchFilter(legacy, [], { type: "article" })).toBe(true);
    expect(matchesSearchFilter(legacy, [], { curation_status: "inbox" })).toBe(false);
    expect(matchesSearchFilter(inbox, [], { curation_status: "inbox" })).toBe(true);
    expect(matchesSearchFilter(promoted, [], { curation_status: "promoted" })).toBe(true);
    expect(matchesSearchFilter(promoted, [], { curation_status: "inbox" })).toBe(false);
    expect(hitMetadata(inbox)).toContain("curation_status: inbox");
  });

  it("sets curation_status: inbox on new enriched sources and preserves promoted/rejected on re-enrich", () => {
    const fm = sourceFrontmatter(
      {
        type: "article",
        fields: { title: "A", summary: "S" },
        provenance: { url: "https://example.test", capturedAt: "2026-12-18", schemaVersion: 1, enrichedBy: "claude" },
      },
      ["source"],
    );
    expect(fm.curation_status).toBe("inbox");

    const promotedDoc = "---\ntype: article\ncuration_status: promoted\ntitle: A\n---\n\nBody\n";
    const reEnrichedPromoted = mergeSourceMarkdown(promotedDoc, fm);
    expect(sourceProperties(reEnrichedPromoted).curation_status).toBe("promoted");

    const rejectedDoc = "---\ntype: article\ncuration_status: rejected\ntitle: A\n---\n\nBody\n";
    const reEnrichedRejected = mergeSourceMarkdown(rejectedDoc, fm);
    expect(sourceProperties(reEnrichedRejected).curation_status).toBe("rejected");

    const legacyDoc = "---\ntype: article\ntitle: A\n---\n\nBody\n";
    const enrichedLegacy = mergeSourceMarkdown(legacyDoc, fm);
    expect(sourceProperties(enrichedLegacy).curation_status).toBe("inbox");
  });
});
