import { describe, expect, it, vi } from "vitest";
import { App, stringifyYaml } from "obsidian";
import { createResearchRepository } from "../../src/research/repositoryFactory";
import { ResearchTools } from "../../src/research/tools";
import { isStaleEvidence, isTrustedEvidence } from "../../src/research/graph";
import { auditProject } from "../../src/research/audit";

const projectPath = "Research/P/Project.md";
const project = { title: "Current project", type: "research-project", project: `[[${projectPath}]]`, question: "Does it hold?", stage: "read", status: "active" };
const note = (frontmatter: Record<string, unknown>, body: string) => `---\n${stringifyYaml(frontmatter)}---\n\n${body}\n`;

describe("research repository vault reads", () => {
  it("distinguishes proposals, matching fingerprints and stale reviewed web evidence", async () => {
    const app = new App();
    app.vault.seed(projectPath, note(project, "# Current project"));
    const path = "Research/P/Sources/Study.md";
    app.vault.seed(path, note({
      title: "Study", type: "research-source", project: project.project, source_kind: "web",
      url: "https://example.org/study", content_fingerprint: "sha256:current",
    }, "# Study\n\nStudy results."));
    const repo = createResearchRepository(app, { ensureFolder: async () => undefined });
    const [source] = (await repo.loadProject(projectPath)).sources;
    const passage = {
      type: "evidence" as const, title: "Passage", path: "Research/P/Evidence/Passage.md", project: projectPath,
      source: path, locatorKind: "page" as const, locatorValue: "1", excerpt: "Study results.", reviewState: "reviewed" as const,
    };
    expect(isStaleEvidence({ ...passage, reviewState: "proposed" }, source)).toBe(false);
    expect(isTrustedEvidence(passage, source)).toBe(false);
    expect(isTrustedEvidence({ ...passage, sourceFingerprint: "sha256:current" }, source)).toBe(true);
    expect(isStaleEvidence({ ...passage, sourceFingerprint: "sha256:old" }, source)).toBe(true);
  });

  it("requires review against the recovered capture and reports the actual enrichment outcome", async () => {
    const app = new App();
    app.vault.seed(projectPath, note(project, "# Current project"));
    const repo = createResearchRepository(app, { ensureFolder: async () => undefined });
    const capture = vi.fn().mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue({ markdown: "Observations", author: "Field team", published: "2026-02-01" });
    const enrich = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const tools = new ResearchTools(repo, capture, undefined, enrich);
    const run = async () => JSON.parse(await tools.call("research_source_import", {
      project: projectPath, title: "Survey", source_kind: "web", url: "https://example.org/survey",
    }));
    const first = await run();
    expect(first).toMatchObject({ captured: false, enriched: false });
    const passage = await repo.createEvidence({ project: projectPath, source: first.path, title: "Observation", excerpt: "Observations", locatorKind: "section", locatorValue: "Results" });
    await repo.reviewEvidence(passage.path, "reviewed");
    const trusted = async () => {
      const snapshot = await repo.loadProject(projectPath);
      return isTrustedEvidence(snapshot.evidence[0], snapshot.sources[0]);
    };
    expect(await trusted()).toBe(false);
    expect(auditProject(await repo.loadProject(projectPath)).some(item => item.code === "stale-evidence")).toBe(true);
    expect(await run()).toMatchObject({ captured: true, enriched: true });
    expect((await repo.loadProject(projectPath)).sources[0]).toMatchObject({ authors: ["Field team"], published: "2026-02-01" });
    expect(await trusted()).toBe(false);
    await repo.reviewEvidence(passage.path, "reviewed");
    expect(await trusted()).toBe(true);
    await run();
    expect(enrich).toHaveBeenCalledTimes(2);
  });

  it("serializes concurrent URL imports across repositories and matches explicit identifiers", async () => {
    const app = new App();
    app.vault.seed(projectPath, note(project, "# Current project"));
    const repo = () => createResearchRepository(app, { ensureFolder: async () => undefined });
    const web = { sourceKind: "web" as const, url: "https://example.org/tides" };
    const [first, second] = await Promise.all(["Tides", "Alternate"].map(title => repo().importSource(projectPath, { title, ...web })));
    expect(second).toMatchObject({ kind: "duplicate", path: first!.path });
    const source = { sourceKind: "vault" as const, canonicalId: "survey:42" };
    const original = await repo().importSource(projectPath, { title: "Survey", ...source });
    expect(await repo().importSource(projectPath, { title: "Survey notes", ...source })).toMatchObject({ kind: "duplicate", path: original.path });
    expect((await repo().loadProject(projectPath)).sources).toHaveLength(2);
  });

  it("fills a metadata-only web record on retry and never replaces captured text or notes", async () => {
    const app = new App();
    app.vault.seed(projectPath, note(project, "# Current project"));
    const repo = createResearchRepository(app, { ensureFolder: async () => undefined });
    const capture = vi.fn().mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({ markdown: "Observed $& tide 🌊." })
      .mockResolvedValueOnce({ markdown: "Different page" });
    const tools = new ResearchTools(repo, capture);
    const run = async () => JSON.parse(await tools.call("research_source_import", {
      project: projectPath, title: "Tides", source_kind: "web", url: "https://example.org/tides",
    }));
    const first = await run();
    expect(first).toMatchObject({ kind: "created", captured: false });
    const file = app.vault.getMarkdownFiles().find(f => f.path === first.path)!;
    await app.vault.process(file, raw => raw + "Personal notes.\n");
    expect(await run()).toMatchObject({ kind: "duplicate", path: first.path, captured: true });
    const saved = await app.vault.read(file);
    expect(saved).toContain("Personal notes.");
    expect(saved).toContain("content_fingerprint:");
    expect((await repo.loadProject(projectPath)).sources).toMatchObject([{ capturedContent: "Observed $& tide 🌊." }]);
    expect(await run()).toMatchObject({ kind: "duplicate", path: first.path, captured: false });
    expect(await app.vault.read(file)).toBe(saved);
  });

  it("leaves a changed URL untouched during a retry", async () => {
    const app = new App();
    app.vault.seed(projectPath, note(project, "# Current project"));
    const repo = createResearchRepository(app, { ensureFolder: async () => undefined });
    const source = { title: "Tides", sourceKind: "web" as const, url: "https://example.org/tides" };
    const { path } = await repo.importSource(projectPath, source);
    const file = app.vault.getMarkdownFiles().find(f => f.path === path)!;
    const edited = (await app.vault.read(file)).replaceAll(source.url, "https://example.org/other");
    const process = app.vault.process.bind(app.vault);
    vi.spyOn(app.vault, "process").mockImplementationOnce(async (target, update) => {
      await app.vault.modify(target, edited);
      return process(target, update);
    });
    await expect(repo.importSource(projectPath, { ...source, capturedContent: "Old page" })).rejects.toThrow(/changed/);
    expect(await app.vault.read(file)).toBe(edited);
  });

  it("reads frontmatter and body from the same content while metadata lags", async () => {
    const app = new App();
    app.vault.seed(projectPath, note(project, "# Current project"), { frontmatter: { ...project, title: "Old project" } });
    const sourcePath = "Research/P/Sources/S.md";
    const source = { title: "Study", type: "research-source", project: `[[${projectPath}]]`, source_kind: "web", content_fingerprint: "new" };
    app.vault.seed(sourcePath, note(source, "# Source"), { frontmatter: source });
    const evidencePath = "Research/P/Evidence/E.md";
    const evidence = { title: "Result", type: "evidence", project: `[[${projectPath}]]`, source: `[[${sourcePath}]]`, source_fingerprint: "new", locator_kind: "page", locator_value: "4", review_state: "reviewed" };
    app.vault.seed(evidencePath, note(evidence, "> Fresh excerpt."), { frontmatter: { ...evidence, source_fingerprint: "old", review_state: "proposed" } });
    const claim = { title: "Claim", type: "claim", project: `[[${projectPath}]]`, proposition: "It holds.", confidence: "moderate", review_state: "reviewed", supports: [`[[${evidencePath}]]`], challenges: [], contextualizes: [], limitations: [] };
    app.vault.seed("Research/P/Claims/C.md", note(claim, "# Claim"), { frontmatter: claim });
    const repository = createResearchRepository(app, { ensureFolder: async () => undefined });
    const snapshot = await repository.loadProject(projectPath);
    expect(snapshot.project.title).toBe("Current project");
    expect(snapshot.evidence[0]).toMatchObject({ sourceFingerprint: "new", reviewState: "reviewed", excerpt: "Fresh excerpt." });
    expect(snapshot.claims[0]?.trustedSupportCount).toBe(1);
    expect((await repository.listProjects())[0]?.title).toBe("Current project");
  });

  it("does not resurrect removed frontmatter from the metadata cache", async () => {
    const app = new App();
    app.vault.seed(projectPath, "# This is now an ordinary note\n", { frontmatter: project });
    const repository = createResearchRepository(app, { ensureFolder: async () => undefined });
    expect(await repository.listProjects()).toEqual([]);
  });

  it("isolates malformed notes while reporting damaged project records", async () => {
    const app = new App();
    app.vault.seed(projectPath, note(project, "# Project"), { frontmatter: project });
    app.vault.seed("Unrelated.md", "---\ninvalid: [\n---\n", { frontmatter: { title: "Old title" } });
    const damaged = "Research/P/Evidence/Damaged.md";
    app.vault.seed(damaged, "---\ninvalid: [\n---\n\n> Passage\n", { frontmatter: { type: "evidence" } });
    const repository = createResearchRepository(app, { ensureFolder: async () => undefined });
    const debug = vi.spyOn(console, "debug").mockImplementation(() => undefined);
    try {
      expect((await repository.listProjects()).map((item) => item.path)).toEqual([projectPath]);
      const snapshot = await repository.loadProject(projectPath);
      expect(snapshot.evidence).toEqual([]);
      expect(snapshot.issues).toContainEqual(expect.objectContaining({ path: damaged }));
    } finally {
      debug.mockRestore();
    }
  });
});
