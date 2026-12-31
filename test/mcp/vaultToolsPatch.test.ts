import { beforeEach, describe, expect, it } from "vitest";
import { App, parseYaml } from "obsidian";
import { VaultTools } from "../../src/mcp/vaultTools";

// Block-list tags: the fake's processFrontMatter parses only block-list YAML and never updates metadataCache.
const NOTE = "---\ntitle: Plan\ntags:\n  - a\n---\n\n# Plan\n\n## Tasks\n\n- [ ] Create the parser ^t1\n\n## Notes\n\nLast words.\n";

let app: App;
let tools: VaultTools;

beforeEach(() => {
  app = new App();
  app.vault.seed("Plan.md", NOTE);
  tools = new VaultTools(app as never, { allowWrites: true, defaultFolder: "Claude" });
});

const read = () => app.vault.cachedRead(app.vault.getAbstractFileByPath("Plan.md") as never);
const frontmatter = async (): Promise<Record<string, unknown>> => {
  const raw = await read();
  const m = /^---\n([\s\S]*?)\n---/.exec(raw);
  return m ? (parseYaml(m[1]) as Record<string, unknown>) : {};
};

describe("note_patch", () => {
  it("is listed only when writes are allowed", () => {
    expect(tools.definitions().some((d) => d.name === "note_patch")).toBe(true);
    tools.setOptions({ allowWrites: false, defaultFolder: "Claude" });
    expect(tools.definitions().some((d) => d.name === "note_patch")).toBe(false);
  });

  it("appends under a heading", async () => {
    const out = await tools.call("note_patch", { path: "Plan.md", target: { kind: "heading", heading: "Tasks" }, op: "append", content: "- [ ] Write the tests" });
    expect(out).toContain('section "Tasks"');
    expect(await read()).toContain("- [ ] Create the parser ^t1\n- [ ] Write the tests\n\n## Notes");
  });

  it("replaces a block by id, keeping the id", async () => {
    await tools.call("note_patch", { path: "Plan.md", target: { kind: "block", id: "^t1" }, op: "replace", content: "- [x] Create the tokenizer" });
    expect(await read()).toContain("- [x] Create the tokenizer ^t1");
  });

  it("appends to the document", async () => {
    await tools.call("note_patch", { path: "Plan.md", target: { kind: "document" }, op: "append", content: "Tail." });
    expect((await read()).endsWith("Last words.\n\nTail.\n")).toBe(true);
  });

  it("sets and extends frontmatter", async () => {
    await tools.call("note_patch", { path: "Plan.md", target: { kind: "frontmatter", key: "status" }, op: "replace", content: "active" });
    await tools.call("note_patch", { path: "Plan.md", target: { kind: "frontmatter", key: "tags" }, op: "append", content: "b" });
    await tools.call("note_patch", { path: "Plan.md", target: { kind: "frontmatter", key: "tags" }, op: "prepend", content: "z" });
    const fm = await frontmatter();
    expect(fm.status).toBe("active");
    expect(fm.tags).toEqual(["z", "a", "b"]);
  });

  it("resolves frontmatter tags through the vault vocabulary", async () => {
    app.vault.seed("T/A.md", "a", { tags: ["llm"] });
    app.vault.seed("T/B.md", "b", { tags: ["llm"] });
    const out = await tools.call("note_patch", { path: "Plan.md", target: { kind: "frontmatter", key: "tags" }, op: "append", content: "LLMs" });
    expect(out.split("\n").pop()).toBe("Tags mapped to existing: llms → llm");
    expect((await frontmatter()).tags).toEqual(["a", "llm"]);
    await tools.call("note_patch", { path: "Plan.md", target: { kind: "frontmatter", key: "tags" }, op: "replace", content: "x, LLMs" });
    expect((await frontmatter()).tags).toEqual(["x", "llm"]);
  });

  it("rejects append on a scalar frontmatter key, unknown kinds, unknown ops, and missing targets", async () => {
    await expect(tools.call("note_patch", { path: "Plan.md", target: { kind: "frontmatter", key: "title" }, op: "append", content: "x" })).rejects.toThrow(/not a list/);
    await expect(tools.call("note_patch", { path: "Plan.md", target: { kind: "weird" }, op: "append", content: "x" })).rejects.toThrow(/Unknown target kind/);
    await expect(tools.call("note_patch", { path: "Plan.md", target: { kind: "document" }, op: "insert", content: "x" })).rejects.toThrow(/Unknown op/);
    await expect(tools.call("note_patch", { path: "Plan.md", target: { kind: "heading", heading: "Nope" }, op: "append", content: "x" })).rejects.toThrow("Section not found: Nope");
  });

  it("rejects setting a Companion-managed frontmatter key", async () => {
    await expect(tools.call("note_patch", { path: "Plan.md", target: { kind: "frontmatter", key: "type" }, op: "replace", content: "claim" })).rejects.toThrow(/managed by Companion/);
    await expect(tools.call("note_patch", { path: "Plan.md", target: { kind: "frontmatter", key: "review_state" }, op: "replace", content: "reviewed" })).rejects.toThrow(/managed by Companion/);
    expect((await frontmatter()).type).toBeUndefined();
  });

  it("rejects modifying Tidy state keys (tidied, tidied_at) via note_patch, update_frontmatter, and note_update", async () => {
    const tidiedNote = "---\ntitle: Plan\ntidied:\n  - lint\ntidied_at: 2026-01-01T12:00:00.000Z\n---\n\n# Plan\n";
    app.vault.seed("Tidied.md", tidiedNote);
    const readTidied = () => app.vault.cachedRead(app.vault.getAbstractFileByPath("Tidied.md") as never);

    await expect(tools.call("note_patch", { path: "Tidied.md", target: { kind: "frontmatter", key: "tidied" }, op: "replace", content: "rename" })).rejects.toThrow(/managed by Companion/);
    await expect(tools.call("note_patch", { path: "Tidied.md", target: { kind: "frontmatter", key: "tidied" }, op: "append", content: "rename" })).rejects.toThrow(/managed by Companion/);
    await expect(tools.call("note_patch", { path: "Tidied.md", target: { kind: "frontmatter", key: "tidied_at" }, op: "replace", content: "2026-01-02T12:00:00.000Z" })).rejects.toThrow(/managed by Companion/);

    await expect(tools.call("update_frontmatter", { path: "Tidied.md", fields: { tidied: ["rename", "lint"] } })).rejects.toThrow(/managed by Companion/);
    await expect(tools.call("update_frontmatter", { path: "Tidied.md", fields: { tidied: "lint" } })).rejects.toThrow(/managed by Companion/);
    await expect(tools.call("update_frontmatter", { path: "Tidied.md", fields: { tidied_at: "2026-01-02T12:00:00.000Z" } })).rejects.toThrow(/managed by Companion/);
    await expect(tools.call("update_frontmatter", { path: "Tidied.md", fields: { enriched_at: "2026-01-02T12:00:00.000Z" } })).rejects.toThrow(/managed by Companion/);

    await expect(tools.call("note_update", { path: "Tidied.md", content: "---\ntitle: Plan\ntidied:\n  - rename\ntidied_at: 2026-01-01T12:00:00.000Z\n---\n\n# Plan\n" })).rejects.toThrow(/managed by Companion/);
    await expect(tools.call("note_update", { path: "Tidied.md", content: "---\ntitle: Plan\ntidied:\n  - lint\ntidied_at: 2026-01-02T12:00:00.000Z\n---\n\n# Plan\n" })).rejects.toThrow(/managed by Companion/);

    expect(await readTidied()).toBe(tidiedNote);
  });

  it("is gated by allowWrites", async () => {
    tools.setOptions({ allowWrites: false, defaultFolder: "Claude" });
    await expect(tools.call("note_patch", { path: "Plan.md", target: { kind: "document" }, op: "append", content: "x" })).rejects.toThrow(/Write tools are disabled/);
  });
});
