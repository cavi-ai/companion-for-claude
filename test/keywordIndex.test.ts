import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { App } from "obsidian";
import { describe, expect, it, vi } from "vitest";
import { keywordVaultSearch, releaseKeywordIndex } from "../src/context/hybridSearch";
import { bm25Score, matchesAny, snippetAround, termStats, tokenize } from "../src/context/search";
import { VaultTools } from "../src/mcp/vaultTools";

const paths = async (app: App, query: string) => (await keywordVaultSearch(app, query)).map((hit) => hit.path);

/** Ranking from a full read of every note. */
async function fullScan(app: App, query: string) {
  const terms = tokenize(query);
  const notes = await Promise.all(app.vault.getMarkdownFiles().map(async (file) => {
    const content = await app.vault.cachedRead(file);
    return { path: file.path, content, stats: termStats(terms, file.path, "", content) };
  }));
  const df = terms.map((_, i) => notes.filter(({ stats }) => stats.counts[i]! > 0 || stats.inPath[i]).length);
  const corpus = { docs: notes.length, avgLength: notes.reduce((sum, { stats }) => sum + stats.length, 0) / notes.length, df };
  return notes
    .filter(({ stats }) => matchesAny(stats))
    .map(({ path, content, stats }) => ({ path, score: bm25Score(stats, corpus), snippet: snippetAround(content, stats.firstIdx) }))
    .sort((a, b) => b.score - a.score);
}

describe("keyword index", () => {
  it("reads only the matching notes once every note is indexed", async () => {
    const app = new App();
    for (let i = 0; i < 500; i++) app.vault.seed(`n${i}.md`, i % 100 === 0 ? "quarterly pricing" : "meeting agenda");
    const read = vi.spyOn(app.vault, "cachedRead");
    expect(await paths(app, "pricing")).toHaveLength(5);
    expect(await paths(app, "pricing")).toHaveLength(5);
    expect(read.mock.calls.length).toBeLessThan(600);
  });

  it("reads at most the returned notes for a search tool call that matches the whole vault", async () => {
    const app = new App();
    for (let i = 0; i < 50; i++) app.vault.seed(`n${i}.md`, "pricing ".repeat(i + 1));
    const semantic = async () => [{ path: "n0.md", text: "semantic excerpt" }];
    const tools = new VaultTools(app, { allowWrites: false, defaultFolder: "Claude", semantic });
    const first = await tools.call("vault_search", { query: "pricing", limit: 5 });
    const read = vi.spyOn(app.vault, "cachedRead");
    expect(await tools.call("vault_search", { query: "pricing", limit: 5 })).toEqual(first);
    expect(read.mock.calls.length).toBeLessThanOrEqual(6);
  });

  it("ranks, scores and excerpts the retrieval fixtures like a full scan", async () => {
    const root = join(__dirname, "fixtures", "retrieval");
    const app = new App();
    for (const topic of readdirSync(join(root, "notes"))) {
      for (const name of readdirSync(join(root, "notes", topic))) app.vault.seed(`${topic}/${name}`, readFileSync(join(root, "notes", topic, name), "utf8"));
    }
    app.vault.seed("edge.md", "Subscriptions, prescription-scripts; naïve İstanbul ΟΔΟΣ 日本語のノート aaaaaaa 𝒜𝒷𝒸");
    const queries = (JSON.parse(readFileSync(join(root, "queries.json"), "utf8")) as Array<{ query: string }>).map(({ query }) => query);
    for (const query of [...queries, "script", "naïve istanbul", "İstanbul", "ΟΔΟΣ", "日本語", "aaa", "𝒜𝒷", "constructor"]) {
      expect(await keywordVaultSearch(app, query), query).toEqual(await fullScan(app, query));
    }
  });

  it("finds a note by its new text after a modify", async () => {
    const app = new App();
    const file = app.vault.seed("a.md", "apple");
    app.vault.seed("b.md", "banana");
    expect(await paths(app, "apple")).toEqual(["a.md"]);
    await app.vault.modify(file, "cherry");
    app.vault.trigger("modify", file);
    expect(await paths(app, "apple")).toEqual([]);
    expect(await paths(app, "cherry")).toEqual(["a.md"]);
  });

  it("finds a created note", async () => {
    const app = new App();
    app.vault.seed("a.md", "apple");
    expect(await paths(app, "apple")).toEqual(["a.md"]);
    app.vault.trigger("create", await app.vault.create("b.md", "apple apple"));
    expect(await paths(app, "apple")).toEqual(["b.md", "a.md"]);
  });

  it("drops a deleted note and reads a new note created at its path", async () => {
    const app = new App();
    const file = app.vault.seed("a.md", "apple");
    app.vault.seed("b.md", "apple");
    expect(await paths(app, "apple")).toEqual(["a.md", "b.md"]);
    vi.spyOn(app.vault, "getMarkdownFiles").mockReturnValueOnce(app.vault.getMarkdownFiles().filter((f) => f !== file));
    app.vault.trigger("delete", file);
    expect(await paths(app, "apple")).toEqual(["b.md"]);
    app.vault.trigger("create", app.vault.seed("a.md", "cherry"));
    expect(await paths(app, "apple")).toEqual(["b.md"]);
    expect(await paths(app, "cherry")).toEqual(["a.md"]);
  });

  it("returns a renamed note under its new path without indexing it again", async () => {
    const app = new App();
    const file = app.vault.seed("draft.md", "apple");
    app.vault.seed("other.md", "banana");
    expect(await paths(app, "draft")).toEqual(["draft.md"]);
    await app.fileManager.renameFile(file, "new.md");
    app.vault.trigger("rename", file, "draft.md");
    const read = vi.spyOn(app.vault, "cachedRead");
    expect(await paths(app, "draft")).toEqual([]);
    expect(read).not.toHaveBeenCalled();
    expect(await paths(app, "apple")).toEqual(["new.md"]);
  });

  it("keeps an edit made before a rename", async () => {
    const app = new App();
    const file = app.vault.seed("draft.md", "apple");
    await paths(app, "apple");
    await app.vault.modify(file, "cherry");
    app.vault.trigger("modify", file);
    await app.fileManager.renameFile(file, "new.md");
    app.vault.trigger("rename", file, "draft.md");
    expect(await paths(app, "cherry")).toEqual(["new.md"]);
  });

  it("refreshes a note edited while it had a non-Markdown extension", async () => {
    const app = new App();
    const file = app.vault.seed("draft.md", "apple");
    expect(await paths(app, "apple")).toEqual(["draft.md"]);

    await app.fileManager.renameFile(file, "draft.txt");
    file.extension = "txt";
    app.vault.trigger("rename", file, "draft.md");
    await app.vault.modify(file, "cherry");
    app.vault.trigger("modify", file);
    await app.fileManager.renameFile(file, "draft.md");
    file.extension = "md";
    app.vault.trigger("rename", file, "draft.txt");

    expect(await paths(app, "cherry")).toEqual(["draft.md"]);
    expect(await paths(app, "apple")).toEqual([]);
  });

  it("discards a first read interrupted by an edit and rename", async () => {
    const app = new App();
    const file = app.vault.seed("draft.md", "apple");
    vi.spyOn(app.vault, "cachedRead").mockImplementationOnce(async () => {
      await app.vault.modify(file, "cherry");
      app.vault.trigger("modify", file);
      await app.fileManager.renameFile(file, "new.md");
      app.vault.trigger("rename", file, "draft.md");
      return "apple";
    });

    expect(await paths(app, "apple")).toEqual([]);
    expect(await paths(app, "cherry")).toEqual(["new.md"]);
  });

  it("re-reads a note that changed while it was being read", async () => {
    const app = new App();
    const file = app.vault.seed("a.md", "apple");
    vi.spyOn(app.vault, "cachedRead").mockImplementationOnce(async () => {
      await app.vault.modify(file, "cherry");
      app.vault.trigger("modify", file);
      return "apple";
    });
    await paths(app, "apple");
    expect(await paths(app, "apple")).toEqual([]);
    expect(await paths(app, "cherry")).toEqual(["a.md"]);
  });

  it("re-reads a changed note after a failed read", async () => {
    const app = new App();
    const file = app.vault.seed("a.md", "apple");
    await paths(app, "apple");
    await app.vault.modify(file, "cherry");
    app.vault.trigger("modify", file);
    vi.spyOn(app.vault, "cachedRead").mockRejectedValueOnce(new Error("busy"));
    await expect(paths(app, "cherry")).rejects.toThrow("busy");
    expect(await paths(app, "cherry")).toEqual(["a.md"]);
  });

  it("reads each note once for concurrent first queries", async () => {
    const app = new App();
    for (let i = 0; i < 20; i++) app.vault.seed(`n${i}.md`, "meeting");
    const read = vi.spyOn(app.vault, "cachedRead");
    await Promise.all([paths(app, "pricing"), paths(app, "agenda")]);
    expect(read).toHaveBeenCalledTimes(20);
  });

  it("stops following the vault once released", async () => {
    const app = new App();
    app.vault.seed("a.md", "apple");
    await paths(app, "apple");
    const offref = vi.spyOn(app.vault, "offref");
    releaseKeywordIndex(app);
    expect(offref).toHaveBeenCalledTimes(4);
    expect(await paths(app, "apple")).toEqual(["a.md"]);
  });
});
