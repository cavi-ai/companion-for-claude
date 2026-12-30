import { describe, expect, it, vi } from "vitest";
import { buildProjectSnapshot } from "../../src/research/graph";
import { ResearchTools } from "../../src/research/tools";

function repository() {
  return {
    loadProject: vi.fn().mockResolvedValue({ project: { path: "P/Project.md", title: "P", question: "Why?", stage: "frame", status: "active" }, sources: [], evidence: [], claims: [], questions: [], documents: [], issues: [], health: { claimCount: 0, trustedSupportCount: 0, supportedClaimCount: 0 } }),
    loadDraftSections: vi.fn().mockResolvedValue({ format: "none", sections: [], issues: [] }),
    createEvidence: vi.fn().mockResolvedValue({ path: "P/Evidence/E.md" }),
    reviewEvidence: vi.fn(),
    updateEvidenceLocator: vi.fn().mockResolvedValue({ path: "P/Evidence/E.md", locatorKind: "page", locatorValue: "4" }),
    reviewClaim: vi.fn().mockResolvedValue({ path: "P/Claims/C.md", reviewState: "reviewed", limitations: ["Small sample"] }),
    createClaim: vi.fn().mockResolvedValue({ path: "P/Claims/C.md" }),
    linkClaimEvidence: vi.fn().mockResolvedValue(undefined),
    createOutline: vi.fn().mockResolvedValue({ path: "P/Documents/Outline.md" }),
    createProject: vi.fn().mockResolvedValue({ path: "Research/P/Project.md" }),
    importSource: vi.fn().mockResolvedValue({ kind: "created", path: "Research/P/Sources/S.md" }),
  };
}

describe("ResearchTools", () => {
  it("defines compact read/audit tools and write-gated research mutations", () => {
    const names = new ResearchTools(repository() as never).definitions().map(({ name }) => name);
    expect(names).toEqual(expect.arrayContaining(["research_project_create", "research_source_import", "research_project_read", "research_evidence_capture", "research_evidence_review", "research_claim_create", "research_claim_link", "research_audit", "research_outline_generate"]));
  });

  it("declares the conditional title requirement of research_source_import in its schema", () => {
    const schema = new ResearchTools(repository() as never).definitions().find(({ name }) => name === "research_source_import")?.inputSchema as { required: string[]; anyOf: unknown[] };
    expect(schema.required).toEqual(["project", "source_kind"]);
    expect(schema.anyOf).toEqual([
      { required: ["title"] },
      { properties: { source_kind: { const: "zotero" } }, required: ["source_kind", "zotero_key"] },
    ]);
  });

  it("dispatches research_evidence_capture to evidence creation", async () => {
    const repo = repository();
    await new ResearchTools(repo as never).call("research_evidence_capture", { project: "P/Project.md", source: "P/Sources/S.md", title: "E", excerpt: "x" });
    expect(repo.createEvidence).toHaveBeenCalledWith(expect.objectContaining({ reviewState: "proposed" }));
  });

  it("dispatches research_outline_generate to outline creation", async () => {
    const repo = repository();
    await new ResearchTools(repo as never).call("research_outline_generate", { project: "P/Project.md", claims: ["P/Claims/C.md"] });
    expect(repo.createOutline).toHaveBeenCalledWith("P/Project.md", ["P/Claims/C.md"]);
  });

  it("research_project_read reports the derived stage", async () => {
    const repo = repository();
    repo.loadProject.mockResolvedValue(buildProjectSnapshot("P/Project.md", [
      { path: "P/Project.md", title: "P", type: "research-project", project: "P/Project.md", question: "Why?", stage: "frame", status: "active" },
      { path: "P/Sources/S.md", title: "S", type: "research-source", project: "P/Project.md", sourceKind: "web" },
    ], []));
    const result = JSON.parse(await new ResearchTools(repo as never).call("research_project_read", { project: "P/Project.md" })) as { project: { stage: string } };
    expect(result.project.stage).toBe("read");
  });

  it("reviews evidence through the dedicated operation", async () => {
    const repo = repository();
    repo.reviewEvidence.mockResolvedValue({ path: "P/Evidence/E.md", reviewState: "reviewed" });
    expect(JSON.parse(await new ResearchTools(repo as never).call("research_evidence_review", { evidence: "P/Evidence/E.md", review_state: "reviewed" }))).toEqual({ path: "P/Evidence/E.md", review_state: "reviewed" });
    await expect(new ResearchTools(repo as never).call("research_evidence_review", { evidence: "P/Evidence/E.md", review_state: "proposed" })).rejects.toThrow(/review state/i);
  });

  it("defines and gates the locate and claim review tools", async () => {
    const defs = new ResearchTools(repository() as never).definitions();
    expect(defs.map(({ name }) => name)).toEqual(expect.arrayContaining(["research_evidence_locate", "research_claim_review"]));
    for (const name of ["research_evidence_locate", "research_claim_review"]) {
      expect(defs.find((def) => def.name === name)?.annotations?.readOnlyHint).toBe(false);
    }
  });

  it("locates evidence, applying the locator before review, and validates enums", async () => {
    const repo = repository();
    repo.reviewEvidence.mockResolvedValue({ path: "P/Evidence/E.md", reviewState: "reviewed" });
    const tools = new ResearchTools(repo as never);
    await tools.call("research_evidence_locate", { evidence: "P/Evidence/E.md", locator_kind: "page", locator_value: "4" });
    expect(repo.updateEvidenceLocator).toHaveBeenCalledWith("P/Evidence/E.md", "page", "4");
    await expect(tools.call("research_evidence_locate", { evidence: "P/Evidence/E.md", locator_kind: "chapter", locator_value: "4" })).rejects.toThrow(/locator kind/i);
    repo.updateEvidenceLocator.mockClear();
    await tools.call("research_evidence_review", { evidence: "P/Evidence/E.md", review_state: "reviewed", locator_kind: "page", locator_value: "4" });
    expect(repo.updateEvidenceLocator.mock.invocationCallOrder[0]!).toBeLessThan(repo.reviewEvidence.mock.invocationCallOrder[0]!);
  });

  it("reviews claims with an optional limitation and validates the state", async () => {
    const repo = repository();
    const tools = new ResearchTools(repo as never);
    const result = JSON.parse(await tools.call("research_claim_review", { claim: "P/Claims/C.md", review_state: "reviewed", limitation: "Small sample" }));
    expect(repo.reviewClaim).toHaveBeenCalledWith("P/Claims/C.md", "reviewed", "Small sample");
    expect(result.review_state).toBe("reviewed");
    await expect(tools.call("research_claim_review", { claim: "P/Claims/C.md", review_state: "bogus" })).rejects.toThrow(/review state/i);
  });

  it("validates and delegates project creation and metadata/text source import", async () => {
    const repo = repository();
    const tools = new ResearchTools(repo as never);
    await tools.call("research_project_create", { title: "Alpha", question: "Why?", folder: "Research/Alpha", audience: "Reviewers" });
    expect(repo.createProject).toHaveBeenCalledWith({ title: "Alpha", question: "Why?", folder: "Research/Alpha", audience: "Reviewers" });
    await tools.call("research_source_import", { project: "Research/Alpha/Project.md", title: "Paper", source_kind: "doi", doi: "10.1/x", captured_text: "Canonical text", authors: ["A"] });
    expect(repo.importSource).toHaveBeenCalledWith("Research/Alpha/Project.md", expect.objectContaining({ sourceKind: "doi", capturedContent: "Canonical text", authors: ["A"] }));
  });

  it("auto-captures web sources when no captured_text is given", async () => {
    const repo = repository();
    const capture = vi.fn().mockResolvedValue({ markdown: "# Clean article", author: "Ada Lovelace", published: "2026-01-05" });
    const tools = new ResearchTools(repo as never, capture);
    const result = JSON.parse(await tools.call("research_source_import", { project: "P/Project.md", title: "Post", source_kind: "web", url: "https://example.test/post" }));
    expect(capture).toHaveBeenCalledWith("https://example.test/post");
    expect(repo.importSource).toHaveBeenCalledWith("P/Project.md", expect.objectContaining({
      sourceKind: "web", capturedContent: "# Clean article", authors: ["Ada Lovelace"], published: "2026-01-05",
    }));
    expect(result.captured).toBe(true);
  });

  it("keeps caller-provided capture and metadata over auto-capture", async () => {
    const repo = repository();
    const capture = vi.fn().mockResolvedValue({ markdown: "# Should not be used" });
    const tools = new ResearchTools(repo as never, capture);
    await tools.call("research_source_import", { project: "P/Project.md", title: "Post", source_kind: "web", url: "https://example.test/post", captured_text: "Caller text" });
    expect(capture).not.toHaveBeenCalled();
    expect(repo.importSource).toHaveBeenCalledWith("P/Project.md", expect.objectContaining({ capturedContent: "Caller text" }));
  });

  it("falls back to metadata-only import when web capture fails", async () => {
    const repo = repository();
    const capture = vi.fn().mockRejectedValue(new Error("HTTP 503"));
    const tools = new ResearchTools(repo as never, capture);
    const result = JSON.parse(await tools.call("research_source_import", { project: "P/Project.md", title: "Post", source_kind: "web", url: "https://example.test/post" }));
    expect(repo.importSource).toHaveBeenCalledWith("P/Project.md", expect.not.objectContaining({ capturedContent: expect.anything() }));
    expect(result.captured).toBe(false);
  });

  it("does not attempt capture for non-web kinds or without a capture dependency", async () => {
    const repo = repository();
    const capture = vi.fn();
    await new ResearchTools(repo as never, capture).call("research_source_import", { project: "P/Project.md", title: "Paper", source_kind: "doi", url: "https://example.test/doi" });
    expect(capture).not.toHaveBeenCalled();
    const noDep = JSON.parse(await new ResearchTools(repo as never).call("research_source_import", { project: "P/Project.md", title: "Post", source_kind: "web", url: "https://example.test/post" }));
    expect(noDep).not.toHaveProperty("captured");
  });

  it("enriches a freshly created source and reports it", async () => {
    const repo = repository();
    const enrichSource = vi.fn().mockResolvedValue(undefined);
    const tools = new ResearchTools(repo as never, undefined, undefined, enrichSource);
    const result = JSON.parse(await tools.call("research_source_import", { project: "P/Project.md", title: "Paper", source_kind: "doi", captured_text: "Canonical text" }));
    expect(enrichSource).toHaveBeenCalledWith("Research/P/Sources/S.md");
    expect(result.enriched).toBe(true);
  });

  it("does not fail the import when enrichment fails, and skips duplicates", async () => {
    const repo = repository();
    const enrichSource = vi.fn().mockRejectedValue(new Error("utility offline"));
    const tools = new ResearchTools(repo as never, undefined, undefined, enrichSource);
    const result = JSON.parse(await tools.call("research_source_import", { project: "P/Project.md", title: "Paper", source_kind: "doi", captured_text: "Canonical text" }));
    expect(result).toMatchObject({ kind: "created", enriched: false });

    repo.importSource.mockResolvedValue({ kind: "duplicate", path: "Research/P/Sources/S.md" });
    const dupe = JSON.parse(await tools.call("research_source_import", { project: "P/Project.md", title: "Paper", source_kind: "doi", captured_text: "Canonical text" }));
    expect(dupe).toMatchObject({ kind: "duplicate" });
    expect(dupe).not.toHaveProperty("enriched");
    expect(enrichSource).toHaveBeenCalledTimes(1);
  });

  it("omits enrichment entirely when no callback is wired", async () => {
    const repo = repository();
    const result = JSON.parse(await new ResearchTools(repo as never).call("research_source_import", { project: "P/Project.md", title: "Paper", source_kind: "doi", captured_text: "Canonical text" }));
    expect(result).not.toHaveProperty("enriched");
  });

  const zoteroWork = {
    adapter: "zotero" as const,
    externalId: "ABCD2345",
    zoteroKey: "ABCD2345",
    title: "Resolved Title",
    authors: ["Ada Researcher"],
    published: "2024-02-03",
    publication: "Journal of Tests",
    doi: "10.1/xyz",
    url: "https://example.test/article",
    abstract: "An abstract.",
  };

  it("resolves a zotero_key into full metadata, title included", async () => {
    const repo = repository();
    const resolve = vi.fn().mockResolvedValue(zoteroWork);
    const tools = new ResearchTools(repo as never, undefined, resolve);
    const result = JSON.parse(await tools.call("research_source_import", { project: "P/Project.md", source_kind: "zotero", zotero_key: "ABCD2345" }));
    expect(resolve).toHaveBeenCalledWith("ABCD2345");
    expect(repo.importSource).toHaveBeenCalledWith("P/Project.md", expect.objectContaining({
      sourceKind: "zotero", zoteroKey: "ABCD2345", title: "Resolved Title", authors: ["Ada Researcher"],
      published: "2024-02-03", publication: "Journal of Tests", doi: "10.1/xyz", url: "https://example.test/article", abstract: "An abstract.",
    }));
    expect(result.zotero_resolved).toBe(true);
  });

  it("keeps caller-provided metadata over the resolved Zotero item", async () => {
    const repo = repository();
    const tools = new ResearchTools(repo as never, undefined, vi.fn().mockResolvedValue(zoteroWork));
    await tools.call("research_source_import", { project: "P/Project.md", source_kind: "zotero", zotero_key: "ABCD2345", title: "Caller Title", authors: ["Caller"], doi: "10.9/caller" });
    expect(repo.importSource).toHaveBeenCalledWith("P/Project.md", expect.objectContaining({ title: "Caller Title", authors: ["Caller"], doi: "10.9/caller" }));
  });

  it("imports key-only when the Zotero lookup fails, and reports it", async () => {
    const repo = repository();
    const tools = new ResearchTools(repo as never, undefined, vi.fn().mockRejectedValue(new Error("HTTP 403")));
    const result = JSON.parse(await tools.call("research_source_import", { project: "P/Project.md", source_kind: "zotero", zotero_key: "ABCD2345", title: "Known Title" }));
    expect(repo.importSource).toHaveBeenCalledWith("P/Project.md", expect.objectContaining({ sourceKind: "zotero", zoteroKey: "ABCD2345", title: "Known Title" }));
    expect(result.zotero_resolved).toBe(false);
  });

  it("requires a title when no Zotero resolution supplies one", async () => {
    const repo = repository();
    await expect(new ResearchTools(repo as never).call("research_source_import", { project: "P/Project.md", source_kind: "zotero", zotero_key: "ABCD2345" })).rejects.toThrow(/title/i);
    await expect(new ResearchTools(repo as never, undefined, vi.fn().mockResolvedValue(undefined)).call("research_source_import", { project: "P/Project.md", source_kind: "zotero", zotero_key: "ABCD2345" })).rejects.toThrow(/title/i);
    expect(repo.importSource).not.toHaveBeenCalled();
  });

  it.each([
    ["research_project_create", { title: "A", question: "", folder: "Research/A" }],
    ["research_source_import", { project: "P/Project.md", title: "S", source_kind: "invented" }],
    ["research_source_import", { project: "P/Project.md", title: "S", source_kind: "pdf", captured_text: 4 }],
    ["research_source_import", { project: "P/Project.md", title: "S", source_kind: "pdf", authors: ["A", 4] }],
  ])("rejects malformed public mutation %s before repository mutation", async (name, args) => {
    const repo = repository();
    await expect(new ResearchTools(repo as never).call(name, args)).rejects.toThrow();
    expect(repo.createProject).not.toHaveBeenCalled();
    expect(repo.importSource).not.toHaveBeenCalled();
  });

  it.each([
    [{ project: "P/Project.md", source: "P/Sources/S.md", title: "E", excerpt: "" }, "excerpt"],
    [{ project: "P/Project.md", source: "P/Sources/S.md", title: "E", excerpt: "x", review_state: "reviewed" }, "locator"],
    [{ project: "P/Project.md", source: "P/Sources/S.md", title: "E", excerpt: "x", review_state: "invented" }, "review state"],
  ])("refuses invalid evidence input before repository mutation", async (args, message) => {
    const repo = repository();
    await expect(new ResearchTools(repo as never).call("research_evidence_capture", args)).rejects.toThrow(new RegExp(message, "i"));
    expect(repo.createEvidence).not.toHaveBeenCalled();
  });

  it.each([
    ["research_evidence_capture", { project: " ", source: "S", title: "E", excerpt: "x" }],
    ["research_evidence_capture", { project: "P", source: "S", title: "E", excerpt: "x", locator_kind: "line" }],
    ["research_claim_create", { project: "P", title: "C", proposition: "x", confidence: "certain" }],
    ["research_claim_create", { project: "P", title: "C", proposition: "x", supports: "E" }],
    ["research_claim_create", { project: "P", title: "C", proposition: "x", supports: [" "] }],
    ["research_claim_link", { project: "P", claim: "C", evidence: "E", relation: "mentions" }],
    ["research_outline_generate", { project: "P", claims: ["C", 4] }],
  ])("rejects malformed %s input before any repository mutation", async (name, args) => {
    const repo = repository();
    await expect(new ResearchTools(repo as never).call(name, args)).rejects.toThrow();
    expect(repo.createEvidence).not.toHaveBeenCalled();
    expect(repo.createClaim).not.toHaveBeenCalled();
    expect(repo.linkClaimEvidence).not.toHaveBeenCalled();
    expect(repo.createOutline).not.toHaveBeenCalled();
  });

  it("delegates evidence creation and lets the repository enforce project source membership", async () => {
    const repo = repository();
    await new ResearchTools(repo as never).call("research_evidence_capture", { project: "P/Project.md", source: "Other/S.md", title: "E", excerpt: "x" });
    expect(repo.createEvidence).toHaveBeenCalledWith(expect.objectContaining({ source: "Other/S.md", reviewState: "proposed" }));
  });

  it("refuses list and wikilink project arguments before fetching a web source", async () => {
    const repo = repository();
    const fetch = vi.fn();
    const tools = new ResearchTools(repo as never, fetch);
    for (const project of [["P/Project.md"], "[[P/Project.md]]"]) {
      await expect(tools.call("research_source_import", { project, title: "Paper", source_kind: "web", url: "https://example.org/paper" })).rejects.toThrow(/project requires/);
    }
    expect(fetch).not.toHaveBeenCalled();
    expect(repo.importSource).not.toHaveBeenCalled();
  });

  it("returns usable paths or omits them when the path sample fills up", async () => {
    const repo = repository();
    const folder = "Long folder/".repeat(15);
    const path = folder + "Project.md";
    const questions = Array.from({ length: 8 }, (_, i) => ({ path: folder + `Questions/Q${i}.md` }));
    const snapshot = await repo.loadProject();
    repo.loadProject.mockResolvedValue({ ...snapshot, project: { ...snapshot.project, path }, questions });
    const result = JSON.parse(await new ResearchTools(repo as never).call("research_project_read", { project: path }));
    expect(result.project.path).toBe(path);
    const { items, omitted } = result.paths.questions;
    expect(items.length).toBeGreaterThan(0);
    expect(omitted).toBeGreaterThan(0);
    expect(items).toEqual(questions.slice(0, 8 - omitted).map((q) => q.path));
  });

  it("returns compact project and audit JSON", async () => {
    const tools = new ResearchTools(repository() as never);
    expect(JSON.parse(await tools.call("research_project_read", { project: "P/Project.md" }))).toEqual(expect.objectContaining({ project: expect.objectContaining({ path: "P/Project.md", title: "P" }), health: expect.any(Object) }));
    expect(JSON.parse(await tools.call("research_audit", { project: "P/Project.md" }))).toEqual([]);
  });

  it("bounds large project reads below the agent result limit while retaining counts and paths", async () => {
    const repo = repository();
    const paths = Array.from({ length: 2_000 }, (_, index) => ({ path: `P/Evidence/Evidence-${index.toString().padStart(4, "0")}.md`, title: `E ${index}` }));
    repo.loadProject.mockResolvedValue({ ...(await repo.loadProject()), evidence: paths, sources: paths, claims: paths, questions: paths, documents: paths });
    const output = await new ResearchTools(repo as never).call("research_project_read", { project: "P/Project.md" });
    const parsed = JSON.parse(output);
    expect(output.length).toBeLessThan(8000);
    expect(parsed.counts.evidence).toBe(2000);
    expect(parsed.paths.evidence.items[0]).toContain("P/Evidence/");
    expect(parsed.paths.evidence.omitted).toBeGreaterThan(0);
  });

  it("returns audit findings with stable rule and exact public shape", async () => {
    const repo = repository();
    repo.loadProject.mockResolvedValue({ ...(await repo.loadProject()), claims: [{ path: "P/C.md", trustedSupportCount: 0, supporting: [], challenging: [], contextual: [] }] });
    const findings = JSON.parse(await new ResearchTools(repo as never).call("research_audit", { project: "P/Project.md" }));
    expect(Object.keys(findings[0])).toEqual(["rule", "code", "severity", "path", "explanation", "repair"]);
    expect(findings[0].rule).toBe("unsupported-claim");
  });
});
