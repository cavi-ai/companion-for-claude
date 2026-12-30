import { describe, it, expect, vi } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { documentationGuide } from "./releaseLayout";
import { App, stringifyYaml } from "obsidian";
import { parse as parseYaml } from "yaml";
import { VaultTools, assertVaultPath, type SemanticSearch } from "../src/mcp/vaultTools";
import { OntologyRegistry } from "../src/ontology/registry";
import { schemaNoteContent, SEED_TYPES } from "../src/ontology/seed";
import type { TypeDef } from "../src/ontology/types";

function tools(allowWrites = true) {
  const app = new App();
  app.vault.seed("Notes/Alpha.md", "# Alpha\nLinks to [[Beta]].\n");
  app.vault.seed("Notes/Beta.md", "# Beta\nStandalone.\n");
  app.vault.seed("Inbox/Gamma.md", "# Gamma\n");
  const vt = new VaultTools(app as never, { allowWrites, defaultFolder: "Claude" });
  return { app, vt };
}

describe("assertVaultPath — vault-escape guard", () => {
  it("accepts normal vault-relative paths", () => {
    expect(assertVaultPath("Notes/Alpha.md")).toBe("Notes/Alpha.md");
    expect(assertVaultPath("")).toBe("");
    // normalizePath strips a leading slash, so an "absolute" path stays in-vault.
    expect(assertVaultPath("/etc/passwd")).toBe("etc/passwd");
  });
  it("rejects `..` traversal", () => {
    expect(() => assertVaultPath("../../../etc/passwd")).toThrow(/escapes the vault/);
    expect(() => assertVaultPath("Notes/../../secret.md")).toThrow(/escapes the vault/);
  });
});

describe("research tools", () => {
  const seedResearchNote = (app: App, path: string, body: string, frontmatter: Record<string, unknown>) =>
    app.vault.seed(path, `---\n${stringifyYaml(frontmatter)}---\n\n${body}`, { frontmatter });

  it("always defines reads/audit but only advertises mutations when writes are enabled", () => {
    const readNames = tools(false).vt.definitions().map(({ name }) => name);
    expect(new Set(readNames).size).toBe(readNames.length);
    expect(readNames.filter((name) => name.startsWith("research_"))).toEqual(["research_project_read", "research_audit"]);
    const writeNames = tools(true).vt.definitions().map(({ name }) => name);
    expect(new Set(writeNames).size).toBe(writeNames.length);
    expect(writeNames.filter((name) => name.startsWith("research_"))).toEqual([
      "research_project_read",
      "research_audit",
      "research_project_create",
      "research_source_import",
      "research_evidence_capture",
      "research_evidence_review",
      "research_evidence_locate",
      "research_claim_review",
      "research_claim_create",
      "research_claim_link",
      "research_outline_generate",
    ]);
  });

  it("creates a project and imports a metadata-only source through the public route", async () => {
    const { app, vt } = tools(true);
    const created = JSON.parse(await vt.call("research_project_create", { title: "Alpha", question: "Why?", folder: "Research/Alpha" }));
    expect(created.path).toBe("Research/Alpha/Project.md");
    const imported = JSON.parse(await vt.call("research_source_import", { project: created.path, title: "Paper", source_kind: "doi", doi: "10.1234/example" }));
    expect(imported.kind).toBe("created");
    expect(app.vault.getAbstractFileByPath(imported.path)).not.toBeNull();
  });

  it("blocks proposed claims at the public outline route without creating a document", async () => {
    const { app, vt } = tools(true);
    const project = JSON.parse(await vt.call("research_project_create", { title: "Trust", question: "What is supported?", folder: "Research/Trust" })).path;
    const source = JSON.parse(await vt.call("research_source_import", { project, title: "Paper", source_kind: "web", url: "https://example.test", captured_text: "Result" })).path;
    const evidence = JSON.parse(await vt.call("research_evidence_capture", { project, source, title: "Result", excerpt: "Result", locator_kind: "section", locator_value: "Results", review_state: "reviewed" })).path;
    const claim = JSON.parse(await vt.call("research_claim_create", { project, title: "Proposed", proposition: "This must not leak", supports: [evidence], review_state: "proposed" })).path;
    await expect(vt.call("research_outline_generate", { project, claims: [claim] })).rejects.toThrow(/proposed claim.*review.*remove/i);
    expect(app.vault.getAbstractFileByPath("Research/Trust/Documents/Outline.md")).toBeNull();
  });

  it("rejects research mutations when MCP writes are disabled", async () => {
    await expect(tools(false).vt.call("research_claim_create", { project: "P/Project.md", title: "C", proposition: "x" })).rejects.toThrow(/disabled/);
    for (const name of ["research_evidence_capture", "research_outline_generate"]) {
      await expect(tools(false).vt.call(name, {})).rejects.toThrow(/disabled/);
    }
  });

  it("reads only the canonical project tree and surfaces damaged research metadata", async () => {
    const app = new App();
    const project = "Research/P/Project.md";
    seedResearchNote(app, project, "# project", { title: "P", type: "research-project", project: `[[${project}]]`, question: "Why?", stage: "frame", status: "active" });
    seedResearchNote(app, "Research/P/Sources/S.md", "# source", { title: "S", type: "research-source", project: `[[${project}]]`, source_kind: "web" });
    seedResearchNote(app, "Research/P/Evidence/Damaged type.md", "# damaged", { title: "Damaged", type: "not-research", project: `[[${project}]]` });
    seedResearchNote(app, "Research/P/Claims/Damaged project.md", "# damaged", { title: "Damaged", type: "claim", project: 42, proposition: "X", confidence: "low", review_state: "proposed" });
    seedResearchNote(app, "Research/P/Loose.md", "not in canonical layout", { type: "not-research" });
    for (let index = 0; index < 100; index += 1) seedResearchNote(app, `Notes/N${index}.md`, "unrelated body", { type: "note" });
    const read = vi.spyOn(app.vault, "cachedRead");
    const output = await new VaultTools(app as never, { allowWrites: false, defaultFolder: "Claude" }).call("research_project_read", { project });
    const summary = JSON.parse(output);
    expect(summary.counts.sources).toBe(1);
    expect(summary.counts.issues).toBe(2);
    expect(summary.paths.issues.items).toEqual(expect.arrayContaining(["Research/P/Evidence/Damaged type.md", "Research/P/Claims/Damaged project.md"]));
    expect(read).toHaveBeenCalledTimes(4);
    read.mockClear();
    const findings = JSON.parse(await new VaultTools(app as never, { allowWrites: false, defaultFolder: "Claude" }).call("research_audit", { project }));
    expect(findings.filter(({ rule }: { rule: string }) => rule === "invalid-record")).toHaveLength(2);
    expect(read).toHaveBeenCalledTimes(4);
  });

  it("refreshes PDF bytes during read-only agent audits and reports stale evidence", async () => {
    const app = new App();
    const project = "Research/P/Project.md";
    const assetPath = "Research/P/Sources/assets/Paper.pdf";
    const asset = app.vault.seed(assetPath, "\u0001");
    const initialDigest = await crypto.subtle.digest("SHA-256", new Uint8Array([1]));
    const initialFingerprint = `sha256:${[...new Uint8Array(initialDigest)].map((value) => value.toString(16).padStart(2, "0")).join("")}`;
    seedResearchNote(app, project, "# project", { title: "P", type: "research-project", project: `[[${project}]]`, question: "Why?", stage: "frame", status: "active" });
    seedResearchNote(app, "Research/P/Sources/Paper.md", "# source", { title: "Paper", type: "research-source", project: `[[${project}]]`, source_kind: "pdf", asset: `[[${assetPath}]]`, content_fingerprint: initialFingerprint });
    seedResearchNote(app, "Research/P/Evidence/Result.md", "> Result", { title: "Result", type: "evidence", project: `[[${project}]]`, source: "[[Research/P/Sources/Paper.md]]", source_fingerprint: initialFingerprint, locator_kind: "page", locator_value: "1", review_state: "reviewed" });
    asset._content = "\u0002";

    const findings = JSON.parse(await new VaultTools(app as never, { allowWrites: false, defaultFolder: "Claude" }).call("research_audit", { project }));

    expect(findings).toEqual(expect.arrayContaining([expect.objectContaining({ rule: "stale-evidence", path: "Research/P/Evidence/Result.md" })]));
  });

  it("fails closed when a read-only agent audit cannot fingerprint an oversized PDF", async () => {
    const app = new App();
    const project = "Research/P/Project.md";
    const sourcePath = "Research/P/Sources/Paper.md";
    const evidencePath = "Research/P/Evidence/Result.md";
    const assetPath = "Research/P/Sources/assets/Paper.pdf";
    const previousFingerprint = `sha256:${"a".repeat(64)}`;
    const asset = app.vault.seed(assetPath, "pdf");
    asset.stat.size = 25 * 1024 * 1024 + 1;
    seedResearchNote(app, project, "# project", { title: "P", type: "research-project", project: `[[${project}]]`, question: "Why?", stage: "frame", status: "active" });
    seedResearchNote(app, sourcePath, "# source", { title: "Paper", type: "research-source", project: `[[${project}]]`, source_kind: "pdf", asset: `[[${assetPath}]]`, content_fingerprint: previousFingerprint });
    seedResearchNote(app, evidencePath, "> Result", { title: "Result", type: "evidence", project: `[[${project}]]`, source: `[[${sourcePath}]]`, source_fingerprint: previousFingerprint, locator_kind: "page", locator_value: "1", review_state: "reviewed" });
    seedResearchNote(app, "Research/P/Claims/Claim.md", "# claim", { title: "Claim", type: "claim", project: `[[${project}]]`, proposition: "Result", confidence: "high", review_state: "reviewed", supports: [`[[${evidencePath}]]`] });

    const findings = JSON.parse(await new VaultTools(app as never, { allowWrites: false, defaultFolder: "Claude" }).call("research_audit", { project }));

    expect(findings).toEqual(expect.arrayContaining([
      expect.objectContaining({ rule: "unverifiable-source", path: sourcePath, severity: "error" }),
      expect.objectContaining({ rule: "unsupported-claim", path: "Research/P/Claims/Claim.md" }),
    ]));
    expect(findings).not.toEqual(expect.arrayContaining([expect.objectContaining({ rule: "stale-evidence" })]));
  });
});

describe("write tools reject vault escapes", () => {
  it("note_create with a traversal folder is refused", async () => {
    const { vt } = tools();
    await expect(vt.call("note_create", { title: "Evil", content: "x", folder: "../../.." })).rejects.toThrow(/escapes the vault/);
  });
  it("note_move to a path outside the vault is refused", async () => {
    const { vt } = tools();
    await expect(vt.call("note_move", { path: "Notes/Alpha.md", to: "../../../tmp/evil.md" })).rejects.toThrow(/escapes the vault/);
  });
});

describe("list_titles", () => {
  it("lists every markdown note's path and title", async () => {
    const { vt } = tools();
    const out = await vt.call("list_titles", {});
    expect(out).toContain("Notes/Alpha.md");
    expect(out).toContain("Notes/Beta.md");
    expect(out).toContain("Inbox/Gamma.md");
    expect(out).toContain("Alpha");
  });
});

function linkedTools() {
  const app = new App();
  app.vault.seed("Notes/Alpha.md", "# Alpha\n[[Beta]]\n");
  app.vault.seed("Notes/Beta.md", "# Beta\n");
  app.vault.seed("Notes/Gamma.md", "# Gamma\n[[Beta]]\n");
  // resolvedLinks: source -> { target: count }
  app.metadataCache.resolvedLinks = {
    "Notes/Alpha.md": { "Notes/Beta.md": 1 },
    "Notes/Beta.md": {},
    "Notes/Gamma.md": { "Notes/Beta.md": 1 },
  };
  return new VaultTools(app as never, { allowWrites: true, defaultFolder: "Claude" });
}

describe("get_backlinks", () => {
  it("lists notes that link to the target", async () => {
    const out = await linkedTools().call("get_backlinks", { path: "Notes/Beta.md" });
    expect(out).toContain("Notes/Alpha.md");
    expect(out).toContain("Notes/Gamma.md");
    expect(out).not.toContain("Notes/Beta.md");
  });

  it("reports when there are no backlinks", async () => {
    const out = await linkedTools().call("get_backlinks", { path: "Notes/Alpha.md" });
    expect(out).toMatch(/No backlinks/);
  });

  it("refuses a note that does not exist", async () => {
    await expect(linkedTools().call("get_backlinks", { path: "Notes/Missing.md" })).rejects.toThrow("Note not found: Notes/Missing.md");
  });
});

describe("get_outgoing_links", () => {
  it("lists the notes a note links to", async () => {
    const out = await linkedTools().call("get_outgoing_links", { path: "Notes/Alpha.md" });
    expect(out).toContain("Notes/Beta.md");
  });

  it("refuses a note that does not exist", async () => {
    await expect(linkedTools().call("get_outgoing_links", { path: "Notes/Missing.md" })).rejects.toThrow("Note not found: Notes/Missing.md");
  });
});

describe("note_update", () => {
  it("replaces the whole note content", async () => {
    const { vt } = tools();
    await vt.call("note_update", { path: "Notes/Beta.md", content: "# Beta\nrewritten\n" });
    const read = await vt.call("note_read", { path: "Notes/Beta.md" });
    expect(read).toBe("# Beta\nrewritten\n");
  });

  it("replaces only a named section when 'section' is given", async () => {
    const { vt } = tools();
    await vt.call("note_update", { path: "Notes/Alpha.md", content: "# Alpha\n\n## Log\nstart\n" });
    await vt.call("note_update", { path: "Notes/Alpha.md", section: "Log", content: "updated" });
    const read = await vt.call("note_read", { path: "Notes/Alpha.md" });
    expect(read).toContain("## Log\n\nupdated\n");
  });

  it("is rejected when writes are disabled", async () => {
    const { vt } = tools(false);
    await expect(vt.call("note_update", { path: "Notes/Beta.md", content: "x" })).rejects.toThrow(/disabled/);
  });

  describe("Companion-managed frontmatter keys, whole-note path", () => {
    function fmTools() {
      const app = new App();
      app.vault.seed("R/E.md", "---\ntype: evidence\nreview_state: reviewed\n---\n\n# E\n");
      app.vault.seed("M/Digest.md", "---\nsession_id: abc\n---\n\n# Digest\n");
      const vt = new VaultTools(app as never, { allowWrites: true, defaultFolder: "Claude" });
      return { app, vt };
    }

    it("rejects a changed reserved key and leaves the file unmodified", async () => {
      const { app, vt } = fmTools();
      const before = await app.vault.cachedRead(app.vault.getAbstractFileByPath("R/E.md") as never);
      await expect(
        vt.call("note_update", { path: "R/E.md", content: "---\ntype: evidence\nreview_state: rejected\n---\n\n# E\n" }),
      ).rejects.toThrow(/managed by Companion/);
      const after = await app.vault.cachedRead(app.vault.getAbstractFileByPath("R/E.md") as never);
      expect(after).toBe(before);
    });

    it("rejects removing the frontmatter block entirely", async () => {
      const { vt } = fmTools();
      await expect(vt.call("note_update", { path: "R/E.md", content: "# E\nno frontmatter\n" })).rejects.toThrow(/managed by Companion/);
    });

    it("rejects adding a reserved key to a note that had none", async () => {
      const { vt } = tools();
      await expect(
        vt.call("note_update", { path: "Notes/Beta.md", content: "---\ntype: claim\n---\n\n# Beta\n" }),
      ).rejects.toThrow(/managed by Companion/);
    });

    it("allows a body-only change with byte-identical frontmatter", async () => {
      const { vt } = fmTools();
      await vt.call("note_update", {
        path: "R/E.md",
        content: "---\ntype: evidence\nreview_state: reviewed\n---\n\n# E\nnew body\n",
      });
      const read = await vt.call("note_read", { path: "R/E.md" });
      expect(read).toContain("new body");
    });

    it("allows changing a non-reserved key while reserved keys stay equal", async () => {
      const { vt } = fmTools();
      await vt.call("note_update", {
        path: "R/E.md",
        content: "---\ntype: evidence\nreview_state: reviewed\nsummary: updated\n---\n\n# E\n",
      });
      const read = await vt.call("note_read", { path: "R/E.md" });
      expect(read).toContain("summary: updated");
    });

    it("still allows a section update on a note with reserved keys", async () => {
      const { vt } = fmTools();
      await vt.call("note_update", {
        path: "M/Digest.md",
        content: "---\nsession_id: abc\n---\n\n# Digest\n\n## Log\nstart\n",
      });
      await vt.call("note_update", { path: "M/Digest.md", section: "Log", content: "updated" });
      const read = await vt.call("note_read", { path: "M/Digest.md" });
      expect(read).toContain("## Log\n\nupdated\n");
    });
  });
});

describe("update_frontmatter", () => {
  it("unions tags (normalized) and preserves other keys and the body", async () => {
    const app = new App();
    app.vault.seed("Notes/Tagged.md", "---\ntitle: Tagged\ntags:\n  - a\n---\n\n# Tagged\nbody\n");
    const vt = new VaultTools(app as never, { allowWrites: true, defaultFolder: "Claude" });
    await vt.call("update_frontmatter", { path: "Notes/Tagged.md", tags: ["B", "a"] });
    const read = await vt.call("note_read", { path: "Notes/Tagged.md" });
    expect(read).toContain('tags:\n  - "a"\n  - "b"\n');
    expect(read).toContain('title: "Tagged"');
    expect(read).toContain("# Tagged\nbody");
  });

  it("is rejected when writes are disabled", async () => {
    const app = new App();
    app.vault.seed("Notes/Tagged.md", "# Tagged\n");
    const vt = new VaultTools(app as never, { allowWrites: false, defaultFolder: "Claude" });
    await expect(vt.call("update_frontmatter", { path: "Notes/Tagged.md", tags: ["x"] })).rejects.toThrow(/disabled/);
  });

  it("refuses to overwrite Companion-managed identity keys", async () => {
    const app = new App();
    app.vault.seed("R/E.md", "---\ntype: evidence\nreview_state: reviewed\n---\n\n# E\n");
    app.vault.seed("M/Digest.md", "---\nsession_id: abc\n---\n\n# Digest\n");
    const vt = new VaultTools(app as never, { allowWrites: true, defaultFolder: "Claude" });

    await expect(vt.call("update_frontmatter", { path: "R/E.md", fields: { type: "claim" } })).rejects.toThrow(/managed by Companion/);
    await expect(vt.call("update_frontmatter", { path: "R/E.md", fields: { review_state: "rejected" } })).rejects.toThrow(/managed by Companion/);
    await expect(vt.call("update_frontmatter", { path: "M/Digest.md", fields: { session_id: "xyz" } })).rejects.toThrow(/managed by Companion/);
    // Reserved keys are untouched, and ordinary keys still work.
    await vt.call("update_frontmatter", { path: "R/E.md", fields: { status: "active" } });
    const read = await vt.call("note_read", { path: "R/E.md" });
    expect(read).toContain('type: "evidence"');
    expect(read).toContain('status: "active"');
  });
});

describe("frontmatter_query", () => {
  function fmTools() {
    const app = new App();
    app.vault.seed("P/A.md", "# A", { frontmatter: { type: "project", status: "active" } });
    app.vault.seed("P/B.md", "# B", { frontmatter: { type: "project", status: "done" } });
    app.vault.seed("N/C.md", "# C", { frontmatter: { type: "note", tags: ["x", "y"] } });
    return new VaultTools(app as never, { allowWrites: true, defaultFolder: "Claude" });
  }

  it("lists notes that have a frontmatter field", async () => {
    const out = await fmTools().call("frontmatter_query", { field: "status" });
    expect(out).toContain("P/A.md");
    expect(out).toContain("P/B.md");
    expect(out).not.toContain("N/C.md");
  });

  it("filters by scalar value", async () => {
    const out = await fmTools().call("frontmatter_query", { field: "type", value: "project" });
    expect(out).toContain("P/A.md");
    expect(out).toContain("P/B.md");
    expect(out).not.toContain("N/C.md");
  });

  it("matches membership when the field is an array", async () => {
    const out = await fmTools().call("frontmatter_query", { field: "tags", value: "x" });
    expect(out).toContain("N/C.md");
    expect(out).not.toContain("P/A.md");
  });

  it("reports when nothing matches", async () => {
    const out = await fmTools().call("frontmatter_query", { field: "missing" });
    expect(out).toMatch(/No notes/);
  });
});

describe("note_move", () => {
  function moveTools(allowWrites = true) {
    const app = new App();
    app.vault.seed("Inbox/Draft.md", "# Draft\n");
    return { app, vt: new VaultTools(app as never, { allowWrites, defaultFolder: "Claude" }) };
  }

  it("moves a note to a new path", async () => {
    const { vt } = moveTools();
    const msg = await vt.call("note_move", { path: "Inbox/Draft.md", to: "Notes/Final.md" });
    expect(msg).toContain("Notes/Final.md");
    expect(await vt.call("note_read", { path: "Notes/Final.md" })).toBe("# Draft\n");
    await expect(vt.call("note_read", { path: "Inbox/Draft.md" })).rejects.toThrow(/not found/);
  });

  it("is rejected when writes are disabled", async () => {
    const { vt } = moveTools(false);
    await expect(vt.call("note_move", { path: "Inbox/Draft.md", to: "Notes/Final.md" })).rejects.toThrow(/disabled/);
  });
});

async function seededRegistry(): Promise<OntologyRegistry> {
  const reg = new OntologyRegistry({
    listSchemaNotes: () =>
      Promise.resolve(
        SEED_TYPES.map((d) => {
          const content = schemaNoteContent(d);
          const m = content.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/)!;
          return { path: `Ontology/${d.name}.md`, frontmatter: parseYaml(m[1] ?? "") as Record<string, unknown>, body: m[2] ?? "" };
        }),
      ),
    parseYaml,
  });
  await reg.load();
  return reg;
}

describe("note_create with ontology", () => {
  async function ontologyTools() {
    const reg = await seededRegistry();
    const app = new App();
    const vt = new VaultTools(app as never, { allowWrites: true, defaultFolder: "Claude", ontology: () => reg });
    return { app, vt };
  }

  const workbench = new URL("../../agent-plugin/skills/research-workbench/SKILL.md", import.meta.url);
  const guide = documentationGuide("research-workbench");
  it.each([guide, ...(existsSync(new URL("../../agent-plugin/capabilities.json", import.meta.url)) ? [workbench] : [])])("executes the published question example in %s", async (file) => {
    const { vt } = await ontologyTools();
    const instructions = readFileSync(file, "utf8");
    const example = JSON.parse(instructions.split("```json")[1]!.split("```")[0]!);
    const { path: project } = JSON.parse(await vt.call("research_project_create", {
      title: "Estuary", folder: "Research/Estuary", question: "What explains salinity changes?",
    }));
    await vt.call("note_create", example);
    const snapshot = JSON.parse(await vt.call("research_project_read", { project }));
    expect(snapshot.counts).toMatchObject({ questions: 1, issues: 0 });
    const body = (await vt.call("note_read", { path: snapshot.paths.questions.items[0] })).split("---")[2]!;
    expect(body.trim()).toBe(`# ${example.title}\n\n${example.properties.question}\n\n${example.content}`);
    expect(JSON.parse(await vt.call("research_audit", { project }))).toEqual([]);
    if (file === workbench) {
      const names = vt.definitions().map(({ name }) => name).filter((name) => name.startsWith("research_"));
      expect([...new Set(instructions.match(/\bresearch_[a-z_]+\b/g))].sort()).toEqual(names.sort());
    }
  });

  async function study() {
    const { app, vt } = await ontologyTools();
    const project = JSON.parse(await vt.call("research_project_create", {
      title: "Tides", question: "What changes?", folder: "Research/Tides",
    })).path as string;
    const title = "Q1: Seasonal effects";
    const question = "Does rainfall explain the difference?";
    const properties = { project: `[[${project}]]`, question, status: "open" };
    const input = { title, content: `# ${title}\n\n## Question\n\n${question}\n\n## Scope\n\nThree estuaries.`, type: "research-question", properties };
    return { app, vt, project, input };
  }

  it("registers one canonical question, without a second title, question or numbered copy", async () => {
    const { app, vt, project, input } = await study();
    await vt.call("note_create", input);
    const path = "Research/Tides/Questions/Q1 Seasonal effects.md";
    const markdown = await vt.call("note_read", { path });
    const body = markdown.split("---")[2]!;
    expect(body.trim()).toBe(input.content);
    expect(markdown).toContain(`project: "[[${project}]]"`);
    expect(parseYaml(markdown.split("---")[1]!).cssclasses).toEqual(["cc-question-title"]);
    expect(JSON.parse(await vt.call("research_project_read", { project })).counts).toMatchObject({ questions: 1, issues: 0 });
    expect(JSON.parse(await vt.call("research_audit", { project }))).toEqual([]);
    await expect(vt.call("note_create", input)).rejects.toThrow(/already exists/);
    await expect(vt.call("note_create", { ...input, title: "Q2" })).rejects.toThrow(/already exists/);
    expect(app.vault.getMarkdownFiles()).toHaveLength(2);
  });

  it("rejects a parallel duplicate question with a different title", async () => {
    const { vt, project, input } = await study();
    const results = await Promise.allSettled([
      vt.call("note_create", input),
      vt.call("note_create", { ...input, title: "Another title", content: "Compare two stations." }),
    ]);
    expect(results[0]).toMatchObject({ status: "fulfilled" });
    expect(results[1]).toMatchObject({ status: "rejected", reason: expect.objectContaining({ message: expect.stringContaining("already exists") }) });
    expect(JSON.parse(await vt.call("research_project_read", { project })).counts.questions).toBe(1);
  });

  it.each([["<!--", "-->"], ["%%", "%%"], ["```text", "```"]])("adds the visible question when the supplied copy is inside %s", async (open, close) => {
    const { vt, input } = await study();
    const question = input.properties.question;
    const content = `${open}\n${question}\n${close}\n\n## Scope\n\nThree estuaries.`;
    await vt.call("note_create", { ...input, content });
    const markdown = await vt.call("note_read", { path: "Research/Tides/Questions/Q1 Seasonal effects.md" });
    const body = markdown.slice(markdown.indexOf("\n---\n") + 5).trim();
    expect(body).toBe(`# ${input.title}\n\n${question}\n\n${content}`);
  });

  it.each(["-->", "--!>"])("keeps one visible question after an HTML comment ending with %s", async (close) => {
    const { vt, input } = await study();
    const content = `<!-- Working notes\n${close}\n\n${input.properties.question}\n\n## Scope\n\nThree estuaries.`;
    await vt.call("note_create", { ...input, content });
    const markdown = await vt.call("note_read", { path: "Research/Tides/Questions/Q1 Seasonal effects.md" });
    const body = markdown.slice(markdown.indexOf("\n---\n") + 5).trim();
    expect(body).toBe(`# ${input.title}\n\n${content}`);
  });

  it("keeps the supplied context and one visible question when generating headings", async () => {
    const { vt, input } = await study();
    const question = input.properties.question;
    await vt.call("note_create", { ...input, title: question, content: "## Evidence needed\n\nMatched samples.", tags: ["hydrology"] });
    const md = await vt.call("note_read", { path: "Research/Tides/Questions/Does rainfall explain the difference.md" });
    expect(md).toContain("hydrology");
    expect(md.split("---")[2]!.trim()).toBe(`# ${question}\n\n## Evidence needed\n\nMatched samples.`);
  });

  it("preserves scope and alternative explanations when the question doubles as its title", async () => {
    const { vt, input, project } = await study();
    const title = input.properties.question;
    const context = "## Scope\n\nCompare three estuaries.\n\n## Alternative\n\nTest for a depth effect.";
    const properties = { ...input.properties, about: `[[${project}]]` };
    await vt.call("note_create", { ...input, title, properties, content: `# ${title}\r\n\r\n# ${title}\r\n## Question\n\n${title}\n\n${context}` });
    const md = await vt.call("note_read", { path: "Research/Tides/Questions/Does rainfall explain the difference.md" });
    expect(md.split("---")[2]!.trim()).toBe(`# ${title}\n\n${context}`);
    expect(md).toContain(`about: "[[${project}]]"`);
    expect(JSON.parse(await vt.call("research_audit", { project }))).toEqual([]);
  });

  it.each([
    { project: ["[[Research/Tides/Project.md]]"] }, { project: undefined }, { project: "Research/Tides/Project.md" },
    { project: "[[Outside/Project.md]]" }, { project: "[[../Project.md]]" }, { question: "  " }, { status: "done" },
    { about: ["[[Research/Tides/Project.md]]"] }, { about: "[[Other/Sources/Study.md]]" },
  ])("refuses invalid question metadata before writing %j", async (invalid) => {
    const { app, vt, input } = await study();
    await expect(vt.call("note_create", { ...input, properties: { ...input.properties, ...invalid } })).rejects.toThrow();
    expect(app.vault.getMarkdownFiles()).toHaveLength(1);
  });

  it("reports a damaged question without creating a numbered copy or rewriting its project", async () => {
    const { app, vt, project, input } = await study();
    const path = "Research/Tides/Questions/Q1 Seasonal effects.md";
    const damaged = `---\n${stringifyYaml({ type: input.type, title: input.title, ...input.properties, project: [input.properties.project] })}---\n\n${input.content}`;
    app.vault.seed(path, damaged);
    expect(JSON.parse(await vt.call("research_audit", { project }))).toContainEqual(expect.objectContaining({
      path, rule: "invalid-record", explanation: expect.stringContaining("project requires one quoted wikilink"),
    }));
    await expect(vt.call("note_create", input)).rejects.toThrow(/already exists/);
    await expect(vt.call("note_patch", { path, op: "replace", target: { kind: "frontmatter", key: "project" }, content: input.properties.project })).rejects.toThrow(/managed/);
    await expect(vt.call("note_update", { path, content: input.content })).rejects.toThrow(/managed/);
    expect(await vt.call("note_read", { path })).toBe(damaged);
    expect(app.vault.getMarkdownFiles()).toHaveLength(2);
  });

  it("refuses wrong folders and generic creation of repository-owned records", async () => {
    const { app, vt, input } = await study();
    await expect(vt.call("note_create", { ...input, folder: "Other/Questions" })).rejects.toThrow(/Questions/);
    await expect(vt.call("note_create", { ...input, type: "research-source" })).rejects.toThrow(/research_/);
    expect(app.vault.getMarkdownFiles()).toHaveLength(1);
  });

  it("keeps sources and questions distinct beyond the filename limit", async () => {
    const { vt, project, input } = await study();
    const prefix = "Seasonal samples ".repeat(6);
    for (const region of ["North", "South"]) {
      const title = prefix + region;
      const args = { project, title, source_kind: "web", url: "https://example.org/" + region, captured_text: region };
      const { path } = JSON.parse(await vt.call("research_source_import", args));
      expect(path.split("/").pop()!.length).toBeLessThanOrEqual(83);
      expect(await vt.call("note_read", { path })).toContain(title);
      expect(JSON.parse(await vt.call("research_source_import", args))).toEqual({ kind: "duplicate", path });
      await vt.call("note_create", { ...input, title: title + "?", properties: { ...input.properties, question: "What changed in " + region + "?" } });
    }
    const snapshot = JSON.parse(await vt.call("research_project_read", { project }));
    expect(snapshot.counts).toMatchObject({ questions: 2, sources: 2, issues: 0 });
  });

  it("keeps the exact source title but uses a link-safe file name and refuses collisions", async () => {
    const { vt, project } = await study();
    const args = { project, title: "A: B [field] #1?", source_kind: "web", url: "https://example.org/a", captured_text: "First result" };
    const result = JSON.parse(await vt.call("research_source_import", args));
    expect(result.path).toBe("Research/Tides/Sources/A B field 1.md");
    expect(await vt.call("note_read", { path: result.path })).toContain('title: "A: B [field] #1?"');
    await expect(vt.call("research_source_import", { ...args, title: "A B field 1", url: "https://example.org/b", captured_text: "Other" })).rejects.toThrow(/already exists/);
    expect(await vt.call("note_read", { path: result.path })).toContain("First result");
  });

  it.each(["Record  with spaces", "Long title ".repeat(9).trim()])("rejects a retry when a research record already uses the original filename %s", async (title) => {
    const { app, vt, project } = await study();
    const { path: source } = JSON.parse(await vt.call("research_source_import", { project, title: "Paper", source_kind: "vault" }));
    const calls = [
      ["research_source_import", { project, title, source_kind: "vault" }],
      ["research_evidence_capture", { project, title, source, excerpt: "Observed result." }],
      ["research_claim_create", { project, title, proposition: "The result generalizes." }],
    ] as const;
    for (const [tool, args] of calls) {
      const { path } = JSON.parse(await vt.call(tool, args));
      const existingPath = `${path.slice(0, path.lastIndexOf("/"))}/${title}.md`;
      await app.fileManager.renameFile(app.vault.getAbstractFileByPath(path) as never, existingPath);
      await expect(vt.call(tool, args)).rejects.toThrow(`Research record already exists: ${existingPath}`);
      expect(app.vault.getAbstractFileByPath(path)).toBeNull();
    }
  });

  it("writes type + validated properties into frontmatter", async () => {
    const { vt } = await ontologyTools();
    const msg = await vt.call("note_create", {
      title: "Franco",
      content: "body",
      type: "person",
      properties: { role: "engineer", works_on: "[[CAVI]]" },
    });
    expect(msg).toContain("Created note:");
    const read = await vt.call("note_read", { path: "Claude/Franco.md" });
    expect(read).toContain('type: "person"');
    expect(read).toContain('role: "engineer"');
    expect(read).toContain('- "[[CAVI]]"'); // scalar relation wrapped to a list
  });

  it("reports conformance issues in the result instead of failing", async () => {
    const { vt } = await ontologyTools();
    const msg = await vt.call("note_create", {
      title: "Franco",
      content: "body",
      type: "person",
      properties: { banana: 1 },
    });
    expect(msg).toContain("Conformance:");
    expect(msg).toContain("banana");
    const read = await vt.call("note_read", { path: "Claude/Franco.md" });
    expect(read).toContain('type: "person"');
  });

  it("reports an unknown type and creates the note untyped", async () => {
    const { vt } = await ontologyTools();
    const msg = await vt.call("note_create", { title: "Franco", content: "body", type: "ghost" });
    expect(msg).toContain("unknown type");
    expect(msg).toContain("available:");
    expect(msg).toContain("person");
    const read = await vt.call("note_read", { path: "Claude/Franco.md" });
    expect(read).not.toContain("type:");
  });

  it("protects base keys from model-supplied properties", async () => {
    const { vt } = await ontologyTools();
    await vt.call("note_create", {
      title: "Franco",
      content: "body",
      type: "person",
      properties: { tags: "foo", type: "other", role: "x" },
    });
    const read = await vt.call("note_read", { path: "Claude/Franco.md" });
    expect(read).toContain('type: "person"');
    expect(read).toContain('tags:\n  - "claude"');
    expect(read).not.toContain("foo");
    expect(read).not.toContain("other");
    expect(read).toContain('role: "x"');
  });

  it("hides type/properties from the schema when the registry is empty (enabled but not seeded)", async () => {
    const empty = new OntologyRegistry({ listSchemaNotes: () => Promise.resolve([]), parseYaml });
    await empty.load();
    const app = new App();
    const vt = new VaultTools(app as never, { allowWrites: true, defaultFolder: "Claude", ontology: () => empty });
    const noteCreate = vt.definitions().find((d) => d.name === "note_create");
    expect(noteCreate).toBeDefined();
    const props = (noteCreate!.inputSchema as { properties: Record<string, unknown> }).properties;
    expect(props).not.toHaveProperty("type");
    expect(props).not.toHaveProperty("properties");
  });

  it("creates untyped notes when no ontology is wired", async () => {
    const app = new App();
    const vt = new VaultTools(app as never, { allowWrites: true, defaultFolder: "Claude", ontology: () => null });
    const msg = await vt.call("note_create", {
      title: "Franco",
      content: "body",
      type: "person",
      properties: { role: "engineer" },
    });
    expect(msg).not.toContain("Conformance:");
    const read = await vt.call("note_read", { path: "Claude/Franco.md" });
    expect(read).not.toContain("type:");
    expect(read).not.toContain("role:");
    expect(read).toContain('title: "Franco"');
    expect(read).toContain('source: "claude-mcp"');
    expect(read).toContain('tags:\n  - "claude"');
  });

  it("describes the written frontmatter even when the metadata cache lags the write", async () => {
    const { vt, app } = await ontologyTools();
    await vt.call("note_create", { title: "Lagging", content: "body", type: "person", properties: { role: "engineer" } });
    const file = app.vault.getMarkdownFiles().find((f) => f.basename === "Lagging")!;
    // Real Obsidian updates the cache asynchronously: freeze it at the pre-write frontmatter.
    const stale = app.metadataCache.getFileCache(file);
    app.metadataCache.getFileCache = () => stale;
    const msg = await vt.call("update_frontmatter", { path: file.path, fields: { banana: 1 } });
    expect(msg).toContain("Conformance:");
    expect(msg).toContain("banana");
  });
});

describe("vault_search filters", () => {
  function searchTools(semantic?: SemanticSearch) {
    const app = new App();
    app.vault.seed("Research/Alpha/Evidence/E1.md", "pelican pelican pelican", { frontmatter: { type: "research-evidence", project: "[[Research/Alpha/Project.md]]", review_state: "reviewed" }, tags: ["birds/coastal"] });
    app.vault.seed("Research/Beta/Evidence/E2.md", "pelican", { frontmatter: { type: "research-evidence", project: "[[Research/Beta/Project.md]]" } });
    app.vault.seed("Notes/Loose.md", "pelican pelican pelican pelican pelican");
    return new VaultTools(app as never, { allowWrites: false, defaultFolder: "Claude", ...(semantic ? { semantic } : {}) });
  }

  it("type filter drops a higher-scoring untyped note", async () => {
    const out = await searchTools().call("vault_search", { query: "pelican", type: "research-evidence" });
    expect(out).toContain("## Research/Alpha/Evidence/E1.md");
    expect(out).toContain("## Research/Beta/Evidence/E2.md");
    expect(out).not.toContain("Notes/Loose.md");
  });

  it("project filter selects one project by path suffix or full path", async () => {
    const bySuffix = await searchTools().call("vault_search", { query: "pelican", project: "Alpha/Project" });
    expect(bySuffix).toContain("E1.md");
    expect(bySuffix).not.toContain("E2.md");
    const byPath = await searchTools().call("vault_search", { query: "pelican", project: "Research/Beta/Project.md" });
    expect(byPath).toContain("E2.md");
    expect(byPath).not.toContain("E1.md");
  });

  it("tag filter matches a nested child tag", async () => {
    const out = await searchTools().call("vault_search", { query: "pelican", tag: "#birds" });
    expect(out).toContain("E1.md");
    expect(out).not.toContain("E2.md");
    expect(out).not.toContain("Loose.md");
  });

  it("prints the provenance line only for notes that carry those fields", async () => {
    const out = await searchTools().call("vault_search", { query: "pelican" });
    expect(out).toContain("## Research/Alpha/Evidence/E1.md\ntype: research-evidence · project: [[Research/Alpha/Project.md]] · review_state: reviewed\n");
    expect(out).toMatch(/## Notes\/Loose\.md\n(?!type:)/);
  });

  it("passes an accept predicate to semantic search when filtering, at the requested k", async () => {
    const semantic = vi.fn(async () => [{ path: "Research/Beta/Evidence/E2.md", text: "beta chunk" }]);
    const out = await searchTools(semantic).call("vault_search", { query: "pelican", limit: 4, type: "research-evidence" });
    expect(semantic).toHaveBeenCalledWith("pelican", 4, expect.any(Function));
    const accept = semantic.mock.calls[0]?.[2] as (path: string) => boolean;
    expect(accept("Notes/Loose.md")).toBe(false);
    expect(accept("Research/Beta/Evidence/E2.md")).toBe(true);
    expect(out).not.toContain("Loose.md");
    expect(out).toContain("E2.md");
  });

  it("keeps the requested semantic k and passes no predicate when unfiltered", async () => {
    const semantic = vi.fn(async () => []);
    await searchTools(semantic).call("vault_search", { query: "pelican", limit: 4 });
    const call = semantic.mock.calls[0];
    expect(call?.[0]).toBe("pelican");
    expect(call?.[1]).toBe(4);
    expect(call?.length === 2 || call?.[2] === undefined).toBe(true);
  });

  it("names the active filters when nothing matches", async () => {
    expect(await searchTools().call("vault_search", { query: "pelican", type: "nope" })).toBe('No matches for "pelican" (type: nope).');
  });
});

describe("vault_search type filter with an ontology", () => {
  function typedApp(): App {
    const app = new App();
    app.vault.seed("Clips/Article.md", "pelican", { frontmatter: { type: "article" } });
    app.vault.seed("Clips/Source.md", "pelican", { frontmatter: { type: "source" } });
    app.vault.seed("Clips/Memo.md", "pelican", { frontmatter: { type: "memo" } });
    app.vault.seed("Notes/Loose.md", "pelican pelican");
    return app;
  }
  function registryOf(defs: () => TypeDef[]): OntologyRegistry {
    return new OntologyRegistry({
      listSchemaNotes: () =>
        Promise.resolve(
          defs().map((d) => {
            const m = schemaNoteContent(d).match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/)!;
            return { path: `Ontology/${d.name}.md`, frontmatter: parseYaml(m[1] ?? "") as Record<string, unknown>, body: m[2] ?? "" };
          }),
        ),
      parseYaml,
    });
  }

  it("matches a declared subtype: type source returns article notes, article does not return source notes", async () => {
    const reg = await seededRegistry();
    const vt = new VaultTools(typedApp() as never, { allowWrites: false, defaultFolder: "Claude", ontology: () => reg });
    const bySource = await vt.call("vault_search", { query: "pelican", type: "source" });
    expect(bySource).toContain("## Clips/Article.md");
    expect(bySource).toContain("## Clips/Source.md");
    expect(bySource).not.toContain("Memo.md");
    expect(bySource).not.toContain("Loose.md");
    const byArticle = await vt.call("vault_search", { query: "pelican", type: "article" });
    expect(byArticle).toContain("## Clips/Article.md");
    expect(byArticle).not.toContain("Source.md");
  });

  it("falls back to the exact match with no registry or an empty registry", async () => {
    const empty = registryOf(() => []);
    for (const ontology of [() => null, () => empty, undefined]) {
      const vt = new VaultTools(typedApp() as never, { allowWrites: false, defaultFolder: "Claude", ...(ontology ? { ontology } : {}) });
      const out = await vt.call("vault_search", { query: "pelican", type: "source" });
      expect(out).toContain("## Clips/Source.md");
      expect(out).not.toContain("Article.md");
    }
  });

  it("loads the registry on each type-filtered call only, so a schema edit applies to the next search", async () => {
    let parent = "source";
    const reg = registryOf(() => SEED_TYPES.map((d) => (d.name === "article" ? { ...d, extendsType: parent } : d)));
    const load = vi.spyOn(reg, "load");
    const vt = new VaultTools(typedApp() as never, { allowWrites: false, defaultFolder: "Claude", ontology: () => reg });
    await vt.call("vault_search", { query: "pelican" });
    await vt.call("vault_search", { query: "pelican", tag: "x" });
    expect(load).not.toHaveBeenCalled();
    expect(await vt.call("vault_search", { query: "pelican", type: "source" })).toContain("## Clips/Article.md");
    parent = "entity";
    expect(await vt.call("vault_search", { query: "pelican", type: "source" })).not.toContain("Article.md");
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("says in the tool description that subtypes match", () => {
    const def = new VaultTools(new App() as never, { allowWrites: false, defaultFolder: "Claude" }).definitions().find((d) => d.name === "vault_search");
    const props = def?.inputSchema.properties as Record<string, { description: string }>;
    expect(props.type?.description).toMatch(/subtype/);
  });
});

describe("related_notes", () => {
  function relatedTools(related?: (p: string, k: number) => Promise<{ path: string; score: number }[]>) {
    const app = new App();
    app.vault.seed("Notes/A.md", "# A");
    app.vault.seed("Notes/B.md", "# B", { frontmatter: { type: "concept" } });
    app.vault.seed("Notes/C.md", "# C");
    return new VaultTools(app as never, { allowWrites: false, defaultFolder: "Claude", ...(related ? { related } : {}) });
  }

  it("is a read tool listed right after vault_search", () => {
    const names = relatedTools().definitions().map((d) => d.name);
    expect(names.indexOf("related_notes")).toBe(names.indexOf("vault_search") + 1);
  });

  it("errors when semantic search is not wired", async () => {
    await expect(relatedTools().call("related_notes", { path: "Notes/A.md" })).rejects.toThrow("Semantic search is off");
  });

  it("errors on a missing or escaping path", async () => {
    const vt = relatedTools(async () => []);
    await expect(vt.call("related_notes", { path: "Notes/Missing.md" })).rejects.toThrow("Note not found: Notes/Missing.md");
    await expect(vt.call("related_notes", { path: "../x.md" })).rejects.toThrow(/escapes the vault/);
  });

  it("formats hits with score and type, and clamps limit to 1..25", async () => {
    const related = vi.fn(async () => [{ path: "Notes/B.md", score: 0.8312 }, { path: "Notes/C.md", score: 0.5 }]);
    const vt = relatedTools(related);
    expect(await vt.call("related_notes", { path: "Notes/A.md", limit: 99 })).toBe("- Notes/B.md (similarity 0.83) · type: concept\n- Notes/C.md (similarity 0.50)");
    expect(related).toHaveBeenLastCalledWith("Notes/A.md", 25);
    await vt.call("related_notes", { path: "Notes/A.md", limit: 0 });
    expect(related).toHaveBeenLastCalledWith("Notes/A.md", 1);
    await vt.call("related_notes", { path: "Notes/A.md" });
    expect(related).toHaveBeenLastCalledWith("Notes/A.md", 8);
  });

  it("says the note is not indexed when there are no neighbours", async () => {
    expect(await relatedTools(async () => []).call("related_notes", { path: "Notes/A.md" })).toBe("No related notes for Notes/A.md (index empty or note not indexed).");
  });
});

describe("research state through the generic frontmatter tools", () => {
  async function staleEvidence() {
    const { app, vt } = tools(true);
    const project = JSON.parse(await vt.call("research_project_create", { title: "Alpha", question: "Why?", folder: "Research/Alpha" })).path;
    const source = JSON.parse(await vt.call("research_source_import", { project, title: "Paper", source_kind: "vault", captured_text: "Original text." })).path;
    const evidence = JSON.parse(await vt.call("research_evidence_capture", { project, source, title: "Stale result", excerpt: "Original text.", locator_kind: "page", locator_value: "1" })).path;
    const claim = JSON.parse(await vt.call("research_claim_create", { project, title: "Claim", proposition: "P." })).path;
    const sourceFile = app.vault.getAbstractFileByPath(source) as never;
    const text = await app.vault.cachedRead(sourceFile);
    await app.vault.modify(sourceFile, text.replace("Original text.", "Modified text."));
    return { app, vt, project, evidence, claim };
  }
  const staleCount = async (vt: ReturnType<typeof tools>["vt"], project: string) => JSON.parse(await vt.call("research_audit", { project })).filter((f: { rule: string }) => f.rule === "stale-evidence").length;

  it("update_frontmatter review_state reviews stale evidence and clears staleness", async () => {
    const { vt, project, evidence } = await staleEvidence();
    expect(await staleCount(vt, project)).toBe(1);
    const result = await vt.call("update_frontmatter", { path: evidence, fields: { review_state: "reviewed" } });
    expect(result).toBe('Marked "Stale result" reviewed and re-checked it against the current source.');
    expect(await staleCount(vt, project)).toBe(0);
  });

  it("update_frontmatter reviews a claim and refuses invalid evidence values with the allowed list", async () => {
    const { vt, evidence, claim } = await staleEvidence();
    expect(await vt.call("update_frontmatter", { path: claim, fields: { review_state: "reviewed" } })).toContain("reviewed");
    await expect(vt.call("update_frontmatter", { path: evidence, fields: { review_state: "proposed" } })).rejects.toThrow(/reviewed, rejected/);
  });

  it("a lone locator_value pairs with the existing locator_kind; other reserved keys still refuse", async () => {
    const { app, vt, evidence } = await staleEvidence();
    await vt.call("update_frontmatter", { path: evidence, fields: { locator_value: "9" } });
    expect(await app.vault.cachedRead(app.vault.getAbstractFileByPath(evidence) as never)).toMatch(/locator_kind: "?page"?[\s\S]*locator_value: "?9"?/);
    await expect(vt.call("update_frontmatter", { path: evidence, fields: { type: "claim" } })).rejects.toThrow(/managed by Companion/);
    await expect(vt.call("update_frontmatter", { path: evidence, fields: { project: "x" } })).rejects.toThrow(/research_\* tools/);
  });

  it("note_patch routes review_state", async () => {
    const { vt, project, evidence } = await staleEvidence();
    await vt.call("note_patch", { path: evidence, target: { kind: "frontmatter", key: "review_state" }, op: "replace", content: "reviewed" });
    expect(await staleCount(vt, project)).toBe(0);
  });

  it("note_update accepts a review_state-only change and refuses a project change", async () => {
    const { app, vt, project, evidence } = await staleEvidence();
    const file = app.vault.getAbstractFileByPath(evidence) as never;
    const text = await app.vault.cachedRead(file);
    await expect(vt.call("note_update", { path: evidence, content: text.replace(/^project: .*$/m, 'project: "[[Other/Project.md]]"') })).rejects.toThrow(/managed by Companion/);
    await vt.call("note_update", { path: evidence, content: text.replace(/^review_state: .*$/m, "review_state: reviewed") });
    expect(await staleCount(vt, project)).toBe(0);
  });
});

describe("memory_record", () => {
  const MEMORY = "Claude/Sessions/What Claude Knows.md";
  function memTools(enabled = true, source?: string, allowWrites = true) {
    const app = new App();
    const vt = new VaultTools(app as never, {
      allowWrites,
      defaultFolder: "Claude",
      memoryRecord: {
        enabled: () => enabled,
        path: () => MEMORY,
        today: () => "2026-10-02",
        newNote: (body) => `---\ntype: claude-memory\n---\n\n# What Claude Knows\n\n${body}\n`,
        ...(source ? { source } : {}),
      },
    });
    return { app, vt };
  }
  const read = (app: App) => (app.vault.getAbstractFileByPath(MEMORY) as unknown as { _content: string })._content;

  it("is listed and appends a line while writes are on", async () => {
    const { app, vt } = memTools();
    expect(vt.definitions().map(({ name }) => name)).toContain("memory_record");
    expect(await vt.call("memory_record", { fact: "Prefers terse answers", source: "e2e" })).toBe("Recorded.");
    expect(read(app)).toContain("- 2026-10-02 · e2e · Prefers terse answers");
    expect(await vt.call("memory_record", { fact: "prefers TERSE answers" })).toBe("Already recorded.");
  });

  it("is absent and fails closed while writes are off", async () => {
    const { app, vt } = memTools(true, undefined, false);
    expect(vt.definitions().map(({ name }) => name)).not.toContain("memory_record");
    await expect(vt.call("memory_record", { fact: "x1" })).rejects.toThrow("Write tools are disabled");
    expect(app.vault.getAbstractFileByPath(MEMORY)).toBeNull();
  });

  it("is a write tool, so Plan Mode, propose-only runs, and write confirmation gate it", async () => {
    const { isWriteTool } = await import("../src/agent/toolAccess");
    const { vt } = memTools(true);
    expect(isWriteTool(vt.definitions().find(({ name }) => name === "memory_record")!)).toBe(true);
  });

  it("is absent and fails closed when the toggle is off", async () => {
    const { app, vt } = memTools(false);
    expect(vt.definitions().map(({ name }) => name)).not.toContain("memory_record");
    await expect(vt.call("memory_record", { fact: "x1" })).rejects.toThrow("Memory recording is off in Companion settings.");
    expect(app.vault.getAbstractFileByPath(MEMORY)).toBeNull();
  });

  it("is absent when the host gives no memory deps", async () => {
    const { vt } = tools(true);
    expect(vt.definitions().map(({ name }) => name)).not.toContain("memory_record");
    await expect(vt.call("memory_record", { fact: "x1" })).rejects.toThrow("Memory recording is off");
  });

  it("surfaces guard errors", async () => {
    const { vt } = memTools();
    await expect(vt.call("memory_record", { fact: "a".repeat(501) })).rejects.toThrow("fact is over 500 characters");
  });

  it("a host-fixed source overrides the caller's", async () => {
    const { app, vt } = memTools(true, "companion");
    await vt.call("memory_record", { fact: "Uses pnpm", source: "someone-else" });
    expect(read(app)).toContain("· companion · Uses pnpm");
    expect(read(app)).not.toContain("someone-else");
  });

  it("two concurrent calls both land", async () => {
    const { app, vt } = memTools();
    await Promise.all([vt.call("memory_record", { fact: "First fact" }), vt.call("memory_record", { fact: "Second fact" })]);
    expect(read(app)).toContain("First fact");
    expect(read(app)).toContain("Second fact");
  });

  it("concurrent calls onto an existing note both land", async () => {
    const { app, vt } = memTools();
    app.vault.seed(MEMORY, "# What Claude Knows\n\n## A\n\n- x\n");
    await Promise.all([vt.call("memory_record", { fact: "First fact" }), vt.call("memory_record", { fact: "Second fact" })]);
    expect(read(app)).toContain("First fact");
    expect(read(app)).toContain("Second fact");
  });
});

describe("vault_tags output", () => {
  it("lists tags by descending note count, one line each, raw casing kept", async () => {
    const { app, vt } = tools(false);
    app.vault.seed("T/A.md", "a", { tags: ["llm", "Rust"] });
    app.vault.seed("T/B.md", "b", { tags: ["llm"] });
    app.vault.seed("T/C.md", "c", { frontmatter: { tags: ["llm", "solo"] } });
    expect(await vt.call("vault_tags", {})).toBe("- #llm (3)\n- #Rust (1)\n- #solo (1)");
  });

  it("says so when the vault has no tags", async () => {
    expect(await tools(false).vt.call("vault_tags", {})).toBe("No tags in the vault yet.");
  });
});

describe("agent tag resolution", () => {
  function tagged() {
    const { app, vt } = tools(true);
    app.vault.seed("T/A.md", "a", { tags: ["llm"] });
    app.vault.seed("T/B.md", "b", { tags: ["llm"] });
    return { app, vt };
  }

  it("note_create maps a variant to the existing tag and says so on the last line", async () => {
    const { app, vt } = tagged();
    const out = await vt.call("note_create", { title: "N", content: "c", tags: ["llms", "brand-new"] });
    expect(out.split("\n").pop()).toBe("Tags mapped to existing: llms → llm");
    const path = out.split("\n")[0]!.replace("Created note: ", "");
    const written = await app.vault.read(app.vault.getAbstractFileByPath(path) as never);
    expect(written).toContain('tags:\n  - "claude"\n  - "llm"\n  - "brand-new"\n');
  });

  it("note_create adds no mapped line when nothing was mapped", async () => {
    const { vt } = tagged();
    const out = await vt.call("note_create", { title: "N2", content: "c", tags: ["llm", "brand-new"] });
    expect(out).not.toContain("Tags mapped");
  });

  it("update_frontmatter maps agent tags and reports the mapping", async () => {
    const { app, vt } = tagged();
    app.vault.seed("Notes/Tagged.md", "---\ntitle: Tagged\ntags:\n  - a\n---\n\nbody\n");
    const out = await vt.call("update_frontmatter", { path: "Notes/Tagged.md", tags: ["LLMs"] });
    expect(out.split("\n").pop()).toBe("Tags mapped to existing: llms → llm");
    expect(await vt.call("note_read", { path: "Notes/Tagged.md" })).toContain('  - "llm"\n');
  });

  it("update_frontmatter routes a string tags field through the resolver and keeps the list", async () => {
    const { app, vt } = tagged();
    app.vault.seed("Notes/F.md", "---\ntitle: F\ntags:\n  - a\n  - b\n---\n\nbody\n");
    const out = await vt.call("update_frontmatter", { path: "Notes/F.md", fields: { tags: "LLMs" } });
    expect(out.split("\n").pop()).toBe("Tags mapped to existing: llms → llm");
    const text = await vt.call("note_read", { path: "Notes/F.md" });
    expect(text).toContain('  - "a"\n  - "b"\n  - "llm"\n');
  });

  it("note_create reports every mapped input, even one that collapsed onto a tag already present", async () => {
    const { app, vt } = tagged();
    const out = await vt.call("note_create", { title: "N3", content: "c", tags: ["llm", "llms"] });
    expect(out.split("\n").pop()).toBe("Tags mapped to existing: llms → llm");
    const path = out.split("\n")[0]!.replace("Created note: ", "");
    const written = await app.vault.read(app.vault.getAbstractFileByPath(path) as never);
    expect(written.match(/- "llm"/g)).toHaveLength(1);
  });

  it("builds no vocabulary when no tag was supplied", async () => {
    const { app, vt } = tagged();
    app.vault.seed("Notes/G.md", "---\ntitle: G\n---\n\nbody\n");
    const spy = vi.spyOn(app.vault, "getMarkdownFiles");
    await vt.call("note_create", { title: "N4", content: "c" });
    await vt.call("update_frontmatter", { path: "Notes/G.md", fields: { status: "x" } });
    expect(spy).not.toHaveBeenCalled();
    await vt.call("update_frontmatter", { path: "Notes/G.md", tags: ["z"] });
    expect(spy).toHaveBeenCalled();
  });

  it("never resolves the claude base tag", async () => {
    const { app, vt } = tools(true);
    app.vault.seed("T/C1.md", "a", { tags: ["claudes"] });
    app.vault.seed("T/C2.md", "b", { tags: ["claudes"] });
    for (const tags of [[], ["x"]]) {
      const out = await vt.call("note_create", { title: `C${tags.length}`, content: "c", tags });
      const path = out.split("\n")[0]!.replace("Created note: ", "");
      const written = await app.vault.read(app.vault.getAbstractFileByPath(path) as never);
      expect(written).toContain('- "claude"');
      expect(written).not.toContain("claudes");
    }
  });
});

describe("PR-5.1 bounded reads, slicing, schema fix, and profiles", () => {
  it("clamps negative and oversized limits on list_recent and vault_search", async () => {
    const app = new App();
    for (let i = 0; i < 60; i += 1) {
      app.vault.seed(`Notes/N${String(i).padStart(2, "0")}.md`, `# Note ${i}\nsharedterm\n`);
    }
    const vt = new VaultTools(app as never, { allowWrites: false, defaultFolder: "Claude" });

    const negRecent = await vt.output("list_recent", { limit: -5 });
    expect((negRecent.structured as { notes: unknown[] }).notes).toHaveLength(1);

    const zeroSearch = await vt.output("vault_search", { query: "sharedterm", limit: 0 });
    expect((zeroSearch.structured as { results: unknown[] }).results).toHaveLength(1);

    const hugeSearch = await vt.output("vault_search", { query: "sharedterm", limit: 999 });
    expect((hugeSearch.structured as { results: unknown[] }).results).toHaveLength(50);
  });

  it("supports folder, limit, and cursor pagination on list_titles", async () => {
    const app = new App();
    app.vault.seed("Notes/A.md", "# A\n");
    app.vault.seed("Notes/B.md", "# B\n");
    app.vault.seed("Notes/C.md", "# C\n");
    app.vault.seed("Inbox/Z.md", "# Z\n");
    const vt = new VaultTools(app as never, { allowWrites: false, defaultFolder: "Claude" });

    const page1 = await vt.output("list_titles", { folder: "Notes/", limit: 2 });
    const s1 = page1.structured as { notes: { path: string; title: string }[]; nextCursor?: string };
    expect(s1.notes.map((n) => n.path)).toEqual(["Notes/A.md", "Notes/B.md"]);
    expect(s1.nextCursor).toBe("2");
    expect(page1.text).toContain("cursor");

    const page2 = await vt.output("list_titles", { folder: "Notes", limit: 2, cursor: s1.nextCursor });
    const s2 = page2.structured as { notes: { path: string; title: string }[]; nextCursor?: string };
    expect(s2.notes.map((n) => n.path)).toEqual(["Notes/C.md"]);
    expect(s2.nextCursor).toBeUndefined();
  });

  it("supports folder, limit, and cursor pagination on frontmatter_query", async () => {
    const app = new App();
    app.vault.seed("Notes/A.md", "---\nstatus: open\n---\nA", { frontmatter: { status: "open" } });
    app.vault.seed("Notes/B.md", "---\nstatus: open\n---\nB", { frontmatter: { status: "open" } });
    app.vault.seed("Notes/C.md", "---\nstatus: open\n---\nC", { frontmatter: { status: "open" } });
    app.vault.seed("Other/D.md", "---\nstatus: open\n---\nD", { frontmatter: { status: "open" } });
    const vt = new VaultTools(app as never, { allowWrites: false, defaultFolder: "Claude" });

    const page1 = await vt.output("frontmatter_query", { field: "status", value: "open", folder: "Notes", limit: 2 });
    const s1 = page1.structured as { notes: string[]; nextCursor?: string };
    expect(s1.notes).toEqual(["Notes/A.md", "Notes/B.md"]);
    expect(s1.nextCursor).toBe("2");
    expect(page1.text).toContain("cursor");

    const page2 = await vt.output("frontmatter_query", { field: "status", value: "open", folder: "Notes", limit: 2, cursor: s1.nextCursor });
    const s2 = page2.structured as { notes: string[]; nextCursor?: string };
    expect(s2.notes).toEqual(["Notes/C.md"]);
    expect(s2.nextCursor).toBeUndefined();
  });

  it("advertises curation_status in vault_search inputSchema and filters results", async () => {
    const app = new App();
    app.vault.seed("Clips/New.md", "# New\nagentic memory\n", { frontmatter: { curation_status: "inbox" } });
    app.vault.seed("Clips/Good.md", "# Good\nagentic memory\n", { frontmatter: { curation_status: "promoted" } });
    app.vault.seed("Clips/Untyped.md", "# Untyped\nagentic memory\n");
    const vt = new VaultTools(app as never, { allowWrites: false, defaultFolder: "Claude" });

    const def = vt.definitions().find((d) => d.name === "vault_search");
    const props = (def?.inputSchema as { properties?: Record<string, unknown> })?.properties ?? {};
    expect(props.curation_status).toEqual(expect.objectContaining({ type: "string", enum: ["inbox", "promoted", "rejected"] }));

    const promoted = await vt.output("vault_search", { query: "agentic", curation_status: "promoted" });
    expect((promoted.structured as { results: { path: string }[] }).results.map((r) => r.path)).toEqual(["Clips/Good.md"]);
  });

  it("slices note_read with offset and maxChars and marks truncation", async () => {
    const app = new App();
    app.vault.seed("Notes/Long.md", "0123456789ABCDEFGHIJ");
    const vt = new VaultTools(app as never, { allowWrites: false, defaultFolder: "Claude" });

    const sliced = await vt.output("note_read", { path: "Notes/Long.md", offset: 5, maxChars: 6 });
    const structured = sliced.structured as { path: string; content: string; truncated?: boolean; totalChars?: number };
    expect(structured.content).toBe("56789A");
    expect(structured.truncated).toBe(true);
    expect(structured.totalChars).toBe(20);
    expect(sliced.text).toContain("[truncated —");

    const tail = await vt.output("note_read", { path: "Notes/Long.md", offset: 15, maxChars: 10 });
    const tailStructured = tail.structured as { content: string; truncated?: boolean; totalChars?: number };
    expect(tailStructured.content).toBe("FGHIJ");
    expect(tailStructured.truncated).toBe(false);
    expect(tailStructured.totalChars).toBe(20);
  });

  it("does not tell models to set reserved key `type` in update_frontmatter schema", () => {
    const { vt } = tools(true);
    const def = vt.definitions().find((d) => d.name === "update_frontmatter");
    const fieldsProp = ((def?.inputSchema as { properties?: Record<string, { description?: string }> })?.properties ?? {}).fields;
    expect(fieldsProp?.description).not.toContain("{type:'note'}");
    expect(fieldsProp?.description).toContain("{status:'active'}");
  });

  it("filters definitions and blocks disallowed calls under read-lite and research profiles", async () => {
    const app = new App();
    app.vault.seed("Notes/Alpha.md", "# Alpha\n");
    const readLite = new VaultTools(app as never, { allowWrites: true, defaultFolder: "Claude", profile: "read-lite" });
    const readLiteNames = readLite.definitions().map((d) => d.name);
    expect(readLiteNames).toEqual([
      "vault_search",
      "related_notes",
      "note_read",
      "list_recent",
      "vault_tags",
      "frontmatter_query",
    ]);
    expect(readLite.unavailable("list_titles")).toMatch(/read-lite/);
    await expect(readLite.output("list_titles", {})).rejects.toThrow(/read-lite/);
    await expect(readLite.output("note_create", { title: "X", content: "y" })).rejects.toThrow(/read-lite/);

    const registry = new OntologyRegistry({ listSchemaNotes: () => Promise.resolve([]), parseYaml });
    const research = new VaultTools(app as never, { allowWrites: true, defaultFolder: "Claude", profile: "research", ontology: () => registry });
    const researchNames = research.definitions().map((d) => d.name);
    expect(researchNames).toContain("list_titles");
    expect(researchNames).toContain("get_backlinks");
    expect(researchNames).toContain("get_outgoing_links");
    expect(researchNames).toContain("ontology_get");
    expect(researchNames).toContain("research_project_read");
    expect(researchNames).toContain("research_audit");
    expect(researchNames).not.toContain("note_create");
    expect(researchNames).not.toContain("research_claim_create");
    await expect(research.output("note_create", { title: "X", content: "y" })).rejects.toThrow(/research/);
  });
});
