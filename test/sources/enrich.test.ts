import { describe, it, expect, vi } from "vitest";
import { App, TFile } from "obsidian";
import { ClipPageError, enrichCapture } from "../../src/sources/enrich";
import type { EnrichDeps } from "../../src/sources/enrich";
import { markdownBody } from "../../src/sources/enrichmentQuality";
import { parse as parseYaml } from "yaml";

const LEAK = "sk-ant-api03-DEADBEEFDEADBEEFDEADBEEF";

function deps(app: App, complete: EnrichDeps["complete"]): EnrichDeps {
  return { app, complete, baseTags: ["source"], enrichedBy: "claude", now: () => "2026-06-16T00:00:00Z" };
}

const YOUTUBE_CLIP = [
  "---",
  "type: video",
  "title: Tide Talk",
  "channel: Ocean Lab",
  "published: 2026-06-15",
  "source: https://www.youtube.com/watch?v=abc123XYZ00",
  "tags: [ocean]",
  "custom: Keep this",
  "---",
  "A talk from Ocean Lab.",
  "",
].join("\n");

describe("enrichCapture — YouTube clips", () => {
  it.each(["populated clip", "URL-only share"])("rejects secret-bearing YouTube URLs before fetching a %s", async (kind) => {
    const app = new App();
    const url = `https://www.youtube.com/watch?v=abc123XYZ00&token=${LEAK}`;
    const content = kind === "populated clip" ? YOUTUBE_CLIP.replace("https://www.youtube.com/watch?v=abc123XYZ00", url) : url;
    const file = app.vault.seed("Clippings/Tide Talk.md", content);
    const complete = vi.fn(async () => JSON.stringify({ title: "Tide Talk", channel: "Ocean Lab", summary: "A talk about tides." }));
    const fetchTranscript = vi.fn(async () => null);
    const captureWeb = vi.fn(async () => ({ title: "Tide Talk", author: "Ocean Lab", markdown: "A talk about tides." }));

    await expect(enrichCapture({ ...deps(app, complete), fetchTranscript, captureWeb }, {
      kind: "markdown", path: file.path, basename: file.basename, content,
    })).rejects.toThrow("provenance.url: contains secret-bearing content");

    expect(fetchTranscript).not.toHaveBeenCalled();
    expect(captureWeb).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
    expect(await app.vault.read(file)).toBe(content);
  });

  it.each([
    "https://www.youtube.com/watch?v=abc123XYZ00",
    YOUTUBE_CLIP.replace("A talk from Ocean Lab.\n", ""),
  ])("fills a missing YouTube clip body with readable page text (%#)", async (content) => {
    const app = new App();
    const file = app.vault.seed("Clippings/Tide Talk.md", content);
    const pageText = "Ocean Lab explains how the moon drives tides.";
    const result = await enrichCapture({
      ...deps(app, async () => JSON.stringify({ summary: "A talk about tides." })),
      fetchTranscript: async () => null,
      captureWeb: async () => ({ title: "Tide Talk", author: "Ocean Lab", markdown: pageText }),
    }, { kind: "markdown", path: file.path, basename: file.basename, content });

    expect(result.readFromPage).toBe(true);
    expect(markdownBody(await app.vault.read(file))).toBe(`${pageText}\n`);
  });

  it("uses retrieved captions to enrich a URL-only share when the page cannot be read", async () => {
    const app = new App();
    const content = "https://www.youtube.com/watch?v=abc123XYZ00";
    const file = app.vault.seed("Clippings/Tide Talk.md", content);
    const complete: EnrichDeps["complete"] = async (_system, prompt) => {
      if (prompt.includes("<transcript>")) {
        return JSON.stringify({ summary: "How the moon drives tides.", chapters: [{ start: "0:00", title: "Tides" }] });
      }
      expect(prompt).toContain("Welcome to Ocean Lab's Tide Talk.");
      return JSON.stringify({ title: "Tide Talk", channel: "Ocean Lab" });
    };
    const result = await enrichCapture({
      ...deps(app, complete),
      captureWeb: async () => undefined,
      fetchTranscript: async () => ({
        segments: [{ start: 0, text: "Welcome to Ocean Lab's Tide Talk." }, { start: 30, text: "The moon drives tides." }],
        chapters: [],
      }),
    }, { kind: "markdown", path: file.path, basename: file.basename, content });

    const saved = await app.vault.read(file);
    expect(result.readFromPage).toBe(false);
    expect(parseYaml(saved.split("---")[1]!)).toMatchObject({
      source_enriched: true,
      title: "Tide Talk",
      channel: "Ocean Lab",
      transcript_summary: "How the moon drives tides.",
    });
    expect(markdownBody(saved)).toBe(content);
  });

  it.each([
    ["source URL", YOUTUBE_CLIP.replace("abc123XYZ00", "otherVideo1")],
    ["transcript", YOUTUBE_CLIP + "**0:00** · Tides.\n**0:30** · Waves."],
  ])("leaves a clip retryable if its %s changes during basic enrichment", async (field, updated) => {
    const app = new App();
    const file = app.vault.seed("Clippings/Tide Talk.md", YOUTUBE_CLIP);
    const enrich = enrichCapture({
      ...deps(app, async () => {
        await app.vault.modify(file, updated);
        return JSON.stringify({ summary: "A talk from Ocean Lab." });
      }),
      fetchTranscript: async () => null,
    }, { kind: "markdown", path: file.path, basename: file.basename, content: YOUTUBE_CLIP });

    await expect(enrich).rejects.toThrow(`${field} changed`);
    expect(await app.vault.read(file)).toBe(updated);
  });

  it.each([
    ["a".repeat(198) + "🌊!", "a".repeat(198) + "🌊!"],
    ["Tides ".repeat(32) + "underwater currents", "Tides ".repeat(32).trimEnd() + "…"],
  ])("keeps whole characters and words in the short summary (%#)", async (summary, expected) => {
    const app = new App();
    const content = YOUTUBE_CLIP + "**0:00** · Tides.\n**0:30** · Waves.";
    const file = app.vault.seed("Clippings/Tide Talk.md", content);
    const reply = JSON.stringify({ summary, chapters: [{ start: "0:00", title: "Tides" }] });
    await enrichCapture(deps(app, async () => reply), { kind: "markdown", path: file.path, basename: file.basename, content });
    const saved = await app.vault.read(file);
    expect(parseYaml(/^---\n([\s\S]*?)\n---/.exec(saved)?.[1] ?? "")).toMatchObject({
      summary: expected, transcript_summary: summary,
    });
  });

  it("writes caption-grounded fields while preserving clip metadata and body", async () => {
    const app = new App();
    const file = app.vault.seed("Clippings/Tide Talk.md", YOUTUBE_CLIP);
    const complete: EnrichDeps["complete"] = async (_system, prompt) => {
      if (!prompt.includes("2:10 Wind makes waves.")) return "{}";
      return JSON.stringify({
        summary: "The moon drives tides. Wind drives waves.",
        chapters: [{ start: "0:00", title: "Tides", summary: "The moon drives tides." }],
        key_moments: [{ time: "2:09", moment: "Wind drives waves." }],
      });
    };
    const result = await enrichCapture({
      ...deps(app, complete),
      fetchTranscript: async () => ({
        segments: [{ start: 0, text: "The moon drives tides." }, { start: 130, text: "Wind makes waves." }],
        chapters: [],
      }),
    }, { kind: "markdown", path: file.path, basename: "Tide Talk", content: YOUTUBE_CLIP });

    const saved = await app.vault.cachedRead(result.file);
    expect(parseYaml(/^---\n([\s\S]*?)\n---/.exec(saved)?.[1] ?? "")).toMatchObject({
      title: "Tide Talk",
      channel: "Ocean Lab",
      custom: "Keep this",
      tags: ["ocean", "source"],
      source_enriched: true,
      summary: "The moon drives tides. Wind drives waves.",
      transcript_summary: "The moon drives tides. Wind drives waves.",
      chapters: 1,
      key_moments: ["2:10 — Wind drives waves."],
    });
    expect(markdownBody(saved)).toBe(markdownBody(YOUTUBE_CLIP));
  });

  it("summarizes later sections of a long transcript already in the clip", async () => {
    const app = new App();
    const samples = Array.from({ length: 11 }, (_, i) => `**${i}:00** · ${"Tides. ".repeat(800)}`);
    const body = [...samples, "**11:00** · The speaker concludes that wind makes waves."].join("\n");
    const content = `${YOUTUBE_CLIP}\n${body}\n`;
    const file = app.vault.seed("Clippings/Tide Talk.md", content);
    const result = await enrichCapture(deps(app, async (system, prompt) => {
      if (system.startsWith("Combine")) {
        const hasEnding = prompt.includes("Wind makes waves.");
        return JSON.stringify({
          summary: hasEnding ? "Tides and how wind makes waves." : "Tides.",
          chapters: [{ start: "0:00", title: "Tides" }, ...(hasEnding ? [{ start: "11:00", title: "Waves" }] : [])],
          key_moments: hasEnding ? [{ time: "11:00", moment: "Wind makes waves." }] : [],
        });
      }
      if (!prompt.includes("<transcript>")) return "{}";
      const start = /<transcript>\n(\d+:\d+)/.exec(prompt)?.[1] ?? "0:00";
      const hasEnding = prompt.includes("The speaker concludes that wind makes waves.");
      return JSON.stringify({
        summary: hasEnding ? "Wind makes waves." : "Tides.",
        chapters: [{ start, title: "Tides" }],
        key_moments: hasEnding ? [{ time: "11:00", moment: "Wind makes waves." }] : [],
      });
    }), { kind: "markdown", path: file.path, basename: "Tide Talk", content });
    const saved = await app.vault.cachedRead(result.file);
    expect(parseYaml(/^---\n([\s\S]*?)\n---/.exec(saved)?.[1] ?? "")).toMatchObject({
      transcript_summary: "Tides and how wind makes waves.",
      chapters: 2,
      key_moments: ["11:00 — Wind makes waves."],
    });
    expect(markdownBody(saved)).toBe(markdownBody(content));
  });

  it.each([false, true])("saves basic enrichment when captions are unavailable (fetch throws: %s)", async (fetchThrows) => {
    const app = new App();
    const file = app.vault.seed("Clippings/Tide Talk.md", YOUTUBE_CLIP);
    const result = await enrichCapture({
      ...deps(app, async () => JSON.stringify({ summary: "A talk from Ocean Lab." })),
      fetchTranscript: async () => {
        if (fetchThrows) throw new Error("Caption request blocked");
        return null;
      },
    }, { kind: "markdown", path: file.path, basename: "Tide Talk", content: YOUTUBE_CLIP });

    const saved = await app.vault.cachedRead(result.file);
    const props = parseYaml(/^---\n([\s\S]*?)\n---/.exec(saved)?.[1] ?? "");
    expect(props).toMatchObject({ source_enriched: true, summary: "A talk from Ocean Lab." });
    expect(props).not.toHaveProperty("transcript_summary");
    expect(props).not.toHaveProperty("key_moments");
    expect(result.captionsUnavailable).toBe(true);
    expect(markdownBody(saved)).toBe(markdownBody(YOUTUBE_CLIP));
  });

  it("uses clip properties when captions and page text are both unavailable", async () => {
    const app = new App();
    const content = YOUTUBE_CLIP.replace("A talk from Ocean Lab.\n", "");
    const file = app.vault.seed("Clippings/Tide Talk.md", content);
    const result = await enrichCapture({
      ...deps(app, async () => JSON.stringify({ summary: "A tide talk from Ocean Lab." })),
      fetchTranscript: async () => null,
      captureWeb: async () => undefined,
    }, { kind: "markdown", path: file.path, basename: "Tide Talk", content });

    const saved = await app.vault.cachedRead(result.file);
    expect(parseYaml(/^---\n([\s\S]*?)\n---/.exec(saved)?.[1] ?? "")).toMatchObject({
      source_enriched: true,
      summary: "A tide talk from Ocean Lab.",
    });
    expect(markdownBody(saved)).toBe(markdownBody(content));
  });
});

describe("enrichCapture — markdown clip", () => {
  it.each(["title: [broken", "- list item"])("rejects invalid properties before requesting extraction: %s", async (yaml) => {
    const app = new App();
    const before = `---\n${yaml}\n---\n\nBody.  \n`;
    const file = app.vault.seed("Clippings/invalid.md", before, { frontmatter: { title: "Stale cached title" } });
    const complete = vi.fn(async () => JSON.stringify({ title: "Title", site: "Example", summary: "Summary" }));

    await expect(enrichCapture(deps(app, complete), {
      kind: "markdown", path: file.path, basename: "invalid", content: before,
    })).rejects.toThrow("Open the note and fix its opening YAML properties block, then retry.");

    expect(complete).not.toHaveBeenCalled();
    expect(await app.vault.cachedRead(file as TFile)).toBe(before);
  });

  it("preserves newer user frontmatter written while extraction is in flight", async () => {
    const app = new App();
    const initial = [
      "---",
      "title: Initial title",
      "site: Example",
      "tags:",
      "  - initial",
      "---",
      "",
      "Body.",
    ].join("\n");
    const file = app.vault.seed("Clippings/concurrent.md", initial);
    let extractionStarted!: () => void;
    const started = new Promise<void>((resolve) => { extractionStarted = resolve; });
    let finishExtraction!: (reply: string) => void;
    const completion = new Promise<string>((resolve) => { finishExtraction = resolve; });
    const complete = async () => {
      extractionStarted();
      return completion;
    };

    const pending = enrichCapture(deps(app, complete), {
      kind: "markdown",
      path: "Clippings/concurrent.md",
      basename: "concurrent",
      content: initial,
    });
    await started;
    await app.vault.modify(file as TFile, [
      "---",
      "title: User title",
      "site: Example",
      "summary: User summary",
      "tags:",
      "  - '#Source'",
      "  - Research Notes",
      "---",
      "",
      "Body.",
    ].join("\n"));
    finishExtraction(JSON.stringify({ summary: "Model summary", topics: ["model-topic"] }));

    const result = await pending;
    const out = await app.vault.cachedRead(result.file);
    const frontmatter = parseYaml(/^---\n([\s\S]*?)\n---/.exec(out)?.[1] ?? "");
    expect(frontmatter.title).toBe("User title");
    expect(frontmatter.summary).toBe("User summary");
    expect(frontmatter.tags).toEqual(["source", "research-notes", "model-topic"]);
    expect(markdownBody(out)).toBe("\nBody.");
  });

  it("changes frontmatter while preserving every body byte", async () => {
    const app = new App();
    const file = app.vault.seed("Clippings/a.md", "---\nsource: https://stratechery.com/p\n---\n\n# Article body\n\nLine with two spaces.  \n---\nFinal line.\n");
    const complete = async () => JSON.stringify({ title: "A useful title", site: "Stratechery", summary: "A concise summary." });
    const res = await enrichCapture(deps(app, complete), { kind: "markdown", path: "Clippings/a.md", basename: "a", content: (file as TFile)._content });
    expect(res.type).toBe("article");
    const out = await app.vault.cachedRead(res.file);
    expect(parseYaml(/^---\n([\s\S]*?)\n---/.exec(out)?.[1] ?? "").type).toBe("article");
    expect(out).toContain("source_enriched: true");
    expect(markdownBody(out)).toBe("\n# Article body\n\nLine with two spaces.  \n---\nFinal line.\n");
  });

  it("enriches CRLF Markdown through the atomic write path without changing a body byte", async () => {
    const app = new App();
    const before = "---\r\ntitle: CRLF capture\r\nsite: Example\r\n---\r\n\r\n# Body\r\n\r\nTrailing spaces.  \r\n";
    app.vault.seed("Clippings/crlf.md", before);
    const complete = async () => JSON.stringify({ summary: "A concise summary." });

    const res = await enrichCapture(deps(app, complete), {
      kind: "markdown",
      path: "Clippings/crlf.md",
      basename: "crlf",
      content: before,
    });

    const out = await app.vault.cachedRead(res.file);
    expect(out).toContain("\r\n---\r\n\r\n# Body");
    expect(markdownBody(out)).toBe("\r\n# Body\r\n\r\nTrailing spaces.  \r\n");
  });

  it("adds frontmatter to a plain Markdown capture without adding or removing a body byte", async () => {
    const app = new App();
    const before = "# Plain capture\n\nBody with trailing spaces.  \n";
    const file = app.vault.seed("Clippings/plain.md", before);
    const complete = async () => JSON.stringify({ title: "A plain capture", site: "Example", summary: "A concise summary." });

    const res = await enrichCapture(deps(app, complete), {
      kind: "markdown",
      path: "Clippings/plain.md",
      basename: "plain",
      content: (file as TFile)._content,
    });

    const out = await app.vault.cachedRead(res.file);
    expect(out).toContain("source_enriched: true");
    expect(markdownBody(out)).toBe(before);
  });

  it("rejects secret-bearing URL provenance before touching the note", async () => {
    const app = new App();
    const before = "---\nsource: https://example.com/\n---\n\nUntouched.\n";
    const file = app.vault.seed("Clippings/provenance.md", before);
    const complete = async () => JSON.stringify({ title: "Credential safety", site: "Example", summary: "A concise summary." });

    await expect(enrichCapture(deps(app, complete), {
      kind: "markdown",
      path: "Clippings/provenance.md",
      basename: "provenance",
      content: before,
      url: "https://example.com/?token=ghp_abcdefghijklmnopqrstuvwxyz0123",
    })).rejects.toThrow("provenance.url: contains secret-bearing content");

    expect(await app.vault.cachedRead(file as TFile)).toBe(before);
  });

  it("unions existing, base, and normalized topic tags without duplicates", async () => {
    const app = new App();
    const file = app.vault.seed("Clippings/tags.md", "---\ntags:\n  - web-clip\n  - source\nsource: https://example.com/post\n---\n\nBody.\n");
    const complete = async () => JSON.stringify({
      title: "Tag union behavior",
      site: "Example",
      summary: "A concise summary.",
      topics: ["Research Notes", "source", "research-notes"],
    });
    const withOverlappingBase = { ...deps(app, complete), baseTags: ["source", "inbox", "web-clip"] };

    const res = await enrichCapture(withOverlappingBase, {
      kind: "markdown",
      path: "Clippings/tags.md",
      basename: "tags",
      content: (file as TFile)._content,
    });

    const out = await app.vault.cachedRead(res.file);
    const frontmatter = /^---\n([\s\S]*?)\n---/.exec(out)?.[1];
    expect(parseYaml(frontmatter ?? "").tags).toEqual(["web-clip", "source", "inbox", "research-notes"]);
  });

  it("keeps clipper-stamped values and only asks the model for the rest", async () => {
    const app = new App();
    const clipped = [
      "---",
      "type: article",
      "title: Clipped Title",
      "author: Jane Doe",
      "site: Example",
      "published: 2026-07-01",
      "source: https://example.com/post",
      "---",
      "",
      "Body text.",
    ].join("\n");
    const file = app.vault.seed("Clippings/b.md", clipped);
    let system = "";
    const complete = async (sys: string) => {
      system = sys;
      return JSON.stringify({ summary: "A one-liner." });
    };
    const res = await enrichCapture(deps(app, complete), { kind: "markdown", path: "Clippings/b.md", basename: "b", content: (file as TFile)._content });
    // The model was never asked for the page-known fields…
    expect(system).not.toContain("- title (");
    expect(system).not.toContain("- author (");
    expect(system).not.toContain("- site (");
    // …and the clipper's values survive into the enriched note.
    const out = await app.vault.cachedRead(res.file);
    expect(out).toContain("Clipped Title");
    expect(out).toContain("Jane Doe");
    expect(out).toContain("A one-liner.");
    expect(out).toContain("source_enriched: true");
  });
});

describe("enrichCapture — dropped CSV", () => {
  it("creates a sidecar note with derived columns/rows and an embed", async () => {
    const app = new App();
    const complete = async () => JSON.stringify({ title: "Sales", summary: "Monthly sales." });
    const res = await enrichCapture(deps(app, complete), { kind: "datafile", path: "Clippings/sales.csv", basename: "sales", ext: "csv", content: "date,units\n2024,10\n2025,20" });
    expect(res.type).toBe("dataset");
    expect(res.record.fields.columns).toEqual(["date", "units"]);
    expect(res.record.fields.rows).toBe(2);
    const out = await app.vault.cachedRead(res.file);
    expect(out).toContain("![[sales.csv]]");
    expect(out).toContain('asset: "Clippings/sales.csv"');
  });
});

describe("enrichCapture — summary edge cases", () => {
  const clip = "---\nsource: https://example.com/post\n---\n\nTomatoes need water every morning.";
  const enrich = async (content: string, replies: unknown[]) => {
    const app = new App();
    const file = app.vault.seed("Clippings/garden.md", content);
    let call = 0;
    const complete = vi.fn(async () => JSON.stringify(replies[Math.min(call++, replies.length - 1)]));
    const res = await enrichCapture(deps(app, complete), { kind: "markdown", path: file.path, basename: "garden", content });
    const out = await app.vault.cachedRead(res.file);
    return { complete, out, frontmatter: parseYaml(/^---\n([\s\S]*?)\n---/.exec(out)?.[1] ?? "") as Record<string, unknown> };
  };

  it("cuts a model summary over 200 characters at a word boundary", async () => {
    const long = Array.from({ length: 60 }, (_, i) => `word${i}`).join(" ");
    const { frontmatter } = await enrich(clip, [{ title: "Garden tips", site: "Example", summary: long }]);
    const summary = frontmatter.summary as string;
    expect([...summary].length).toBeLessThanOrEqual(200);
    expect(summary.endsWith("…")).toBe(true);
    expect(long.startsWith(summary.slice(0, -1))).toBe(true);
    expect(long.charAt(summary.length - 1)).toBe(" ");
  });

  it("asks again when the summary is blank and writes the answer", async () => {
    const { complete, frontmatter } = await enrich(clip, [
      { title: "Garden tips", site: "Example", summary: "   " },
      { title: "Garden tips", site: "Example", summary: "Water tomatoes each morning." },
    ]);
    expect(complete).toHaveBeenCalledTimes(2);
    expect(frontmatter.summary).toBe("Water tomatoes each morning.");
  });

  it("uses the title as the summary when the model never gives one", async () => {
    const { complete, frontmatter, out } = await enrich(clip, [{ title: "Garden tips", site: "Example", summary: "" }]);
    expect(complete).toHaveBeenCalledTimes(3);
    expect(frontmatter.summary).toBe("Garden tips");
    expect(out).toContain("source_enriched: true");
  });

  it("keeps a summary over 200 characters the note already carries", async () => {
    const long = `${"Tomatoes ".repeat(30)}need water.`;
    const { frontmatter } = await enrich(`---\nsource: https://example.com/post\nsummary: ${long}\n---\n\nTomatoes need water every morning.`, [{ title: "Garden tips", site: "Example" }]);
    expect(frontmatter.summary).toBe(long);
    expect(frontmatter.source_enriched).toBe(true);
  });
});

describe("enrichCapture — extraction failure", () => {
  it.each([
    {
      name: "placeholder title",
      liveFrontmatter: ["title: Untitled", "site: Example", "summary: User summary"],
      message: "title: must be a meaningful, non-placeholder title",
    },
    {
      name: "wrong schema field type",
      liveFrontmatter: ["title: User title", "site: 42", "summary: User summary"],
      message: "fields.site: expected string",
    },
    {
      name: "secret-bearing URL",
      liveFrontmatter: [
        "title: User title",
        "site: Example",
        "summary: User summary",
        "url: https://example.com/?token=ghp_abcdefghijklmnopqrstuvwxyz0123",
      ],
      message: "provenance.url: contains secret-bearing content",
    },
    {
      name: "secret-bearing source URL alias",
      liveFrontmatter: [
        "title: User title",
        "site: Example",
        "summary: User summary",
        "source: https://example.com/?token=ghp_abcdefghijklmnopqrstuvwxyz0123",
      ],
      message: "provenance.source: contains secret-bearing content",
    },
    {
      name: "numeric URL",
      liveFrontmatter: ["title: User title", "site: Example", "summary: User summary", "url: 42"],
      message: "provenance.url: expected string",
    },
    {
      name: "array URL",
      liveFrontmatter: ["title: User title", "site: Example", "summary: User summary", "url:", "  - https://example.com/"],
      message: "provenance.url: expected string",
    },
    {
      name: "object URL with a nested secret",
      liveFrontmatter: [
        "title: User title",
        "site: Example",
        "summary: User summary",
        "url:",
        "  auth:",
        `    token: ${LEAK}`,
      ],
      message: "provenance.url: contains secret-bearing content",
    },
    {
      name: "array source URL alias with a nested secret",
      liveFrontmatter: [
        "title: User title",
        "site: Example",
        "summary: User summary",
        "source:",
        "  - href: https://example.com/",
        `  - token: ${LEAK}`,
      ],
      message: "provenance.source: contains secret-bearing content",
    },
    {
      name: "object source URL alias",
      liveFrontmatter: [
        "title: User title",
        "site: Example",
        "summary: User summary",
        "source:",
        "  href: https://example.com/",
      ],
      message: "provenance.source: expected string",
    },
    {
      name: "array asset provenance",
      capturedFrontmatter: ["type: video", "title: Initial title", "channel: Example"],
      liveFrontmatter: [
        "type: video",
        "title: User title",
        "channel: Example",
        "summary: User summary",
        "asset:",
        "  - Clippings/video.mp4",
      ],
      message: "provenance.assetPath: expected string",
    },
  ])("rejects a concurrent live $name without writing any enrichment", async ({ capturedFrontmatter, liveFrontmatter, message }) => {
    const app = new App();
    const captured = [
      "---",
      ...(capturedFrontmatter ?? ["title: Initial title", "site: Example"]),
      "---",
      "",
      "Body.",
    ].join("\n");
    const file = app.vault.seed("Clippings/live-invalid.md", captured);
    let extractionStarted!: () => void;
    const started = new Promise<void>((resolve) => { extractionStarted = resolve; });
    let finishExtraction!: (reply: string) => void;
    const completion = new Promise<string>((resolve) => { finishExtraction = resolve; });
    const complete = async () => {
      extractionStarted();
      return completion;
    };

    const pending = enrichCapture(deps(app, complete), {
      kind: "markdown",
      path: "Clippings/live-invalid.md",
      basename: "live-invalid",
      content: captured,
    });
    await started;
    const live = ["---", ...liveFrontmatter, "---", "", "Body."].join("\n");
    await app.vault.modify(file as TFile, live);
    const rejected = expect(pending).rejects.toThrow(message);
    finishExtraction(JSON.stringify({ summary: "Model summary" }));

    await rejected;
    const after = await app.vault.cachedRead(file as TFile);
    expect(after).toBe(live);
    expect(after).not.toContain("source_enriched");
  });

  it("propagates the error and leaves the markdown note untouched", async () => {
    const app = new App();
    const file = app.vault.seed("Clippings/x.md", "---\nsource: https://x.com/p\n---\n\nUntouched body.");
    const complete = async () => "not json at all";
    await expect(
      enrichCapture(deps(app, complete), { kind: "markdown", path: "Clippings/x.md", basename: "x", content: (file as TFile)._content }),
    ).rejects.toThrow();
    const out = await app.vault.cachedRead(file as TFile);
    expect(out).not.toContain("source_enriched");
    expect(out).toContain("Untouched body.");
  });

  it("masks secret-shaped text in enriched fields instead of rejecting the clip", async () => {
    const app = new App();
    const before = "---\nsource: https://x.com/p\ntags:\n  - private\n---\n\nUntouched body.  \n";
    const file = app.vault.seed("Clippings/secret.md", before);
    const complete = async () => JSON.stringify({ title: "A safe title", site: "Example", summary: `Summary ${LEAK}` });

    await enrichCapture(deps(app, complete), { kind: "markdown", path: "Clippings/secret.md", basename: "secret", content: (file as TFile)._content });

    const out = await app.vault.cachedRead(file as TFile);
    expect(out).toContain("source_enriched: true");
    expect(out).toContain("Summary ‹REDACTED›");
    expect(out).not.toContain(LEAK);
    expect(out).toContain("Untouched body.");
  });

  it("enriches a security-tool repo clip whose summary quotes example keys and env vars", async () => {
    const app = new App();
    const before = "---\nsource: https://github.com/gitleaks/gitleaks\n---\n\nGitleaks scans git repos for hardcoded secrets.\n";
    const file = app.vault.seed("Clippings/gitleaks.md", before);
    const complete = async () => JSON.stringify({
      title: "Gitleaks",
      site: "GitHub",
      summary: "Detects hardcoded secrets such as AWS keys (AKIAIOSFODNN7EXAMPLE); set GITHUB_TOKEN: environment variable for private repos.",
    });

    await enrichCapture(deps(app, complete), { kind: "markdown", path: "Clippings/gitleaks.md", basename: "gitleaks", content: (file as TFile)._content });

    const out = await app.vault.cachedRead(file as TFile);
    expect(out).toContain("source_enriched: true");
    expect(out).toContain("GITHUB_TOKEN: environment variable");
    expect(out).not.toContain("AKIAIOSFODNN7EXAMPLE");
  });

  it("leaves the complete note unchanged when the atomic pure merge rejects current YAML", async () => {
    const app = new App();
    const captured = "---\ntitle: Captured title\nsite: Example\n---\n\nOriginal body.  \n";
    const file = app.vault.seed("Clippings/atomic.md", captured);
    const complete = async () => JSON.stringify({ summary: "A concise summary." });
    const before = "---\ntitle: [invalid yaml\nsite: Example\n---\n\nOriginal body.  \n";
    await app.vault.modify(file as TFile, before);

    await expect(
      enrichCapture(deps(app, complete), { kind: "markdown", path: "Clippings/atomic.md", basename: "atomic", content: captured }),
    ).rejects.toThrow();

    expect(await app.vault.cachedRead(file as TFile)).toBe(before);
  });
});

describe("enrichCapture — sidecar ownership", () => {
  const capture = { kind: "datafile" as const, path: "Clippings/sales.csv", basename: "sales", ext: "csv", content: "date,units\n2024,10" };
  const complete = async () => JSON.stringify({ title: "Sales", summary: "Monthly sales." });

  it("preserves an unrelated note whose name matches the generated title", async () => {
    const app = new App();
    const original = "# Sales\n\nUser-owned notes.\n";
    const existing = app.vault.seed("Clippings/Sales.md", original);
    const result = await enrichCapture(deps(app, complete), capture);
    expect(await app.vault.read(existing)).toBe(original);
    expect(result.file.path).not.toBe(existing.path);
  });

  it("keeps the sidecar identity, body and custom metadata across title changes", async () => {
    const app = new App();
    const first = await enrichCapture(deps(app, complete), capture);
    const annotated = (await app.vault.read(first.file)).replace("source_enriched:", "reviewer: Franco\nsource_enriched:") + "\nUSER ANNOTATION\n";
    await app.vault.modify(first.file, annotated);
    const second = await enrichCapture(deps(app, async () => JSON.stringify({ title: "Updated sales", summary: "Updated summary." })), { ...capture, content: "date,units\n2024,10\n2025,20" });
    expect(second.file.path).toBe(first.file.path);
    expect(markdownBody(await app.vault.read(second.file))).toBe(markdownBody(annotated));
    expect(parseYaml((await app.vault.read(second.file)).split("---")[1]!)).toMatchObject({ reviewer: "Franco", title: "Sales", rows: 2 });
  });

  it("preserves edits made at the atomic update boundary", async () => {
    const app = new App();
    const first = await enrichCapture(deps(app, complete), capture);
    const process = app.vault.process.bind(app.vault);
    vi.spyOn(app.vault, "process").mockImplementation(async (file, transform) => {
      await app.vault.modify(file, (await app.vault.read(file)) + "\nConcurrent annotation.\n");
      return process(file, transform);
    });
    await enrichCapture(deps(app, complete), capture);
    expect(await app.vault.read(first.file)).toContain("Concurrent annotation.");
  });

  it("refuses an update when the current sidecar ownership changes", async () => {
    const app = new App();
    const first = await enrichCapture(deps(app, complete), capture);
    const process = app.vault.process.bind(app.vault);
    vi.spyOn(app.vault, "process").mockImplementation(async (file, transform) => {
      await app.vault.modify(file, "# Replaced with user-owned content\n");
      return process(file, transform);
    });
    await expect(enrichCapture(deps(app, complete), capture)).rejects.toThrow(/ownership|belongs|changed/);
    expect(await app.vault.read(first.file)).toBe("# Replaced with user-owned content\n");
  });
});

describe("enrichCapture — clip that arrived empty", () => {
  const EMPTY = "---\ntitle: Run it locally\nsource: https://www.reddit.com/r/unsloth/s/3rCTTgaPdB\n---\n";
  const PAGE = "The post explains how to run the model on one GPU.\n\n## Comments\n\nA reply about quantization.";
  const reply = JSON.stringify({ site: "Reddit", summary: "Running the model on one GPU." });

  it.each([
    ["https://example.test/field-report", "https://example.test/field-report"],
    ["---\nsource: https://www.reddit.com/r/example/s/abc\n---\n# Reddit", "https://www.reddit.com/r/example/s/abc"],
  ])("fills a shared placeholder with the page body and title", async (before, source) => {
    const app = new App();
    const file = app.vault.seed("Clippings/share.md", before);
    const captureWeb = vi.fn(async () => ({ title: "Field report", markdown: PAGE }));
    const res = await enrichCapture({ ...deps(app, async () => reply), captureWeb }, {
      kind: "markdown", path: file.path, basename: file.basename, content: before,
    });
    const saved = await app.vault.read(res.file);
    expect(captureWeb).toHaveBeenCalledWith(source);
    expect(markdownBody(saved)).toBe(`${PAGE}\n`);
    expect(saved).toContain("title: Field report");
    expect(saved).toContain(`url: ${source}`);
  });

  it.each(["https://example.test/other", "My own notes."])("keeps an edited URL-only share intact", async (changed) => {
    const app = new App();
    const before = "https://example.test/field-report";
    const file = app.vault.seed("Clippings/share.md", before);
    const captureWeb = async () => {
      await app.vault.modify(file as TFile, changed);
      return { title: "Field report", markdown: PAGE };
    };
    await expect(enrichCapture({ ...deps(app, async () => reply), captureWeb }, {
      kind: "markdown", path: file.path, basename: file.basename, content: before, url: before,
    })).rejects.toThrow("source URL changed");
    expect(await app.vault.read(file as TFile)).toBe(changed);
  });

  it("preserves an article heading named Reddit on another site", async () => {
    const app = new App();
    const before = "---\ntitle: Field report\nsource: https://example.test/field-report\n---\n# Reddit";
    const file = app.vault.seed("Clippings/report.md", before);
    const captureWeb = vi.fn(async () => ({ markdown: PAGE }));
    const result = await enrichCapture({ ...deps(app, async () => reply), captureWeb }, {
      kind: "markdown", path: file.path, basename: file.basename, content: before,
    });
    expect(captureWeb).not.toHaveBeenCalled();
    expect(markdownBody(await app.vault.read(result.file))).toBe("# Reddit");
  });

  it("reads the source page, enriches from it, and fills the body", async () => {
    const app = new App();
    app.vault.seed("Clippings/empty.md", EMPTY);
    const captureWeb = vi.fn(async () => ({ markdown: PAGE }));
    const complete = vi.fn(async () => reply);

    const res = await enrichCapture({ ...deps(app, complete), captureWeb }, { kind: "markdown", path: "Clippings/empty.md", basename: "empty", content: EMPTY });

    expect(captureWeb).toHaveBeenCalledWith("https://www.reddit.com/r/unsloth/s/3rCTTgaPdB");
    expect(complete.mock.calls[0]?.[1]).toContain("run the model on one GPU");
    expect(res.readFromPage).toBe(true);
    const out = await app.vault.cachedRead(res.file);
    expect(markdownBody(out)).toBe(`${PAGE}\n`);
    expect(out).toContain("source_enriched: true");
    expect(out).toContain("summary: Running the model on one GPU.");
  });

  it("recovers a clip whose blank source property accompanies a valid url", async () => {
    const app = new App();
    const before = '---\ntitle: Run it locally\nsource: " "\nurl: https://example.com/post\n---\n';
    const file = app.vault.seed("Clippings/blank-source.md", before);
    const captureWeb = async (url: string) => {
      expect(url).toBe("https://example.com/post");
      return { markdown: PAGE };
    };
    const res = await enrichCapture({ ...deps(app, async () => reply), captureWeb }, {
      kind: "markdown", path: file.path, basename: file.basename, content: before,
    });
    expect(res.readFromPage).toBe(true);
    expect(markdownBody(await app.vault.read(res.file))).toBe(`${PAGE}\n`);
    expect(res.record.provenance.url).toBe("https://example.com/post");
  });

  it("recovers from an explicit capture URL when the note has no URL property", async () => {
    const app = new App();
    const before = "---\ntitle: Run it locally\n---\n";
    const file = app.vault.seed("Clippings/explicit-url.md", before);
    const res = await enrichCapture({ ...deps(app, async () => reply), captureWeb: async () => ({ markdown: PAGE }) }, {
      kind: "markdown", path: file.path, basename: file.basename, content: before, url: "https://example.com/post",
    });
    expect(markdownBody(await app.vault.read(res.file))).toBe(`${PAGE}\n`);
    expect(res.record.provenance.url).toBe("https://example.com/post");
  });

  it.each([
    ["source", "page"], ["url", "page"], ["source", "model"], ["url", "model"],
  ])("keeps a changed %s URL untouched when it changes during the %s request", async (key, phase) => {
    const app = new App();
    const before = `---\ntitle: Run it locally\n${key}: https://example.com/old\n---\n`;
    const changed = before.replace("https://example.com/old", "https://example.com/new");
    const file = app.vault.seed("Clippings/changed-source.md", before);
    const captureWeb = async () => {
      if (phase === "page") await app.vault.modify(file as TFile, changed);
      return { markdown: PAGE };
    };
    const complete = async () => {
      if (phase === "model") await app.vault.modify(file as TFile, changed);
      return reply;
    };
    const pending = enrichCapture({ ...deps(app, complete), captureWeb }, {
      kind: "markdown", path: file.path, basename: file.basename, content: before,
    });
    await expect(pending).rejects.toBeInstanceOf(ClipPageError);
    await expect(pending).rejects.toThrow("source URL changed");
    expect(await app.vault.read(file as TFile)).toBe(changed);
  });

  it.each([
    ["source: https://example.com/old", "source: https://example.com/new"],
    ["url: https://example.com/old", ""],
    ["", "url: https://example.com/new"],
    ["source: https://example.com/old\nurl: https://example.com/old", "source: https://example.com/old\nurl: https://example.com/new"],
  ])("refuses stale metadata on a populated article when %s changes to %s", async (initial, edited) => {
    const app = new App();
    const note = (fields: string) => ["---", "title: Coastal study", "site: Field notes", fields, "---", "A populated article."].join("\n");
    const before = note(initial);
    const file = app.vault.seed("Clippings/article.md", before);
    const complete = async () => {
      await app.vault.modify(file as TFile, note(edited));
      return reply;
    };
    await expect(enrichCapture(deps(app, complete), {
      kind: "markdown", path: file.path, basename: file.basename, content: before,
    })).rejects.toThrow("source URL changed");
    expect(await app.vault.read(file as TFile)).toBe(note(edited));
  });

  it("leaves a clip that has a body to the clip", async () => {
    const app = new App();
    const withBody = `${EMPTY}\nClipped text.\n`;
    app.vault.seed("Clippings/full.md", withBody);
    const captureWeb = vi.fn(async () => ({ markdown: PAGE }));

    const res = await enrichCapture({ ...deps(app, async () => reply), captureWeb }, { kind: "markdown", path: "Clippings/full.md", basename: "full", content: withBody });

    expect(captureWeb).not.toHaveBeenCalled();
    expect(res.readFromPage).toBe(false);
    expect(markdownBody(await app.vault.cachedRead(res.file))).toBe("\nClipped text.\n");
  });

  it("keeps text written into the note while the page was being read", async () => {
    const app = new App();
    const file = app.vault.seed("Clippings/typed.md", EMPTY);
    const captureWeb = vi.fn(async () => {
      await app.vault.modify(file as TFile, `${EMPTY}\nMy own notes.\n`);
      return { markdown: PAGE };
    });

    const res = await enrichCapture({ ...deps(app, async () => reply), captureWeb }, { kind: "markdown", path: "Clippings/typed.md", basename: "typed", content: EMPTY });

    expect(markdownBody(await app.vault.cachedRead(res.file))).toBe("\nMy own notes.\n");
  });

  it.each([undefined, { markdown: "" }, { markdown: "  \n" }])("leaves an empty clip retryable when its page has nothing readable: %j", async (page) => {
    const app = new App();
    const file = app.vault.seed("Clippings/blank.md", EMPTY);
    const complete = vi.fn(async () => reply);

    const pending = enrichCapture({ ...deps(app, complete), captureWeb: async () => page }, { kind: "markdown", path: "Clippings/blank.md", basename: "blank", content: EMPTY });

    await expect(pending).rejects.toBeInstanceOf(ClipPageError);
    await expect(pending).rejects.toThrow("no readable content");
    expect(complete).not.toHaveBeenCalled();
    expect(await app.vault.cachedRead(file as TFile)).toBe(EMPTY);
  });

  it("names the page when it cannot be read and leaves the note for a retry", async () => {
    const app = new App();
    app.vault.seed("Clippings/blocked.md", EMPTY);
    const complete = vi.fn(async () => reply);
    const captureWeb = async () => { throw new Error("Fetch failed with status 403"); };

    const pending = enrichCapture({ ...deps(app, complete), captureWeb }, { kind: "markdown", path: "Clippings/blocked.md", basename: "blocked", content: EMPTY });

    await expect(pending).rejects.toBeInstanceOf(ClipPageError);
    await expect(pending).rejects.toThrow("its page at www.reddit.com could not be read (Fetch failed with status 403)");
    expect(complete).not.toHaveBeenCalled();
    expect(await app.vault.cachedRead(app.vault.getAbstractFileByPath("Clippings/blocked.md") as TFile)).toBe(EMPTY);
  });
});

describe("enrichCapture — author and list property normalization", () => {
  it("keeps a source label and infers the author from the post URL", async () => {
    const { fm } = await clip("source: X\nurl: https://x.com/FieldNotes/status/123\nauthor: null", { author: null });
    expect(fm).toMatchObject({ source: "X", author: "@FieldNotes", url: "https://x.com/FieldNotes/status/123" });
  });

  it("rejects an in-flight change to a managed research record", async () => {
    const app = new App();
    const content = "A note about tides.";
    const file = app.vault.seed("Notes/Tides.md", content);
    const live = "---\ntype: research-question\n---\nWhat affects tides?";
    const complete = async () => {
      await app.vault.modify(file, live);
      return JSON.stringify({ title: "Tide survey", site: "Observatory", summary: "Field survey." });
    };
    await expect(enrichCapture(deps(app, complete), { kind: "markdown", path: file.path, basename: file.basename, content })).rejects.toThrow(/research records/i);
    expect(await app.vault.read(file)).toBe(live);
  });

  async function clip(properties: string, reply: Record<string, unknown> = {}, body = "A note about testing.") {
    const app = new App();
    const content = `---\ntitle: Test report\n${properties}\n---\n${body}`;
    const file = app.vault.seed("Clippings/Test report.md", content);
    const complete = vi.fn(async (_system: string) => JSON.stringify({ site: "Example", summary: "Test results.", ...reply }));
    const result = await enrichCapture(deps(app, complete), { kind: "markdown", path: file.path, basename: file.basename, content });
    const saved = await app.vault.read(file);
    expect(markdownBody(saved)).toBe(body);
    const fm = parseYaml(saved.split("---")[1]!) as Record<string, unknown>;
    expect(fm.source_enriched).toBe(true);
    return { fm, fields: result.record.fields, system: complete.mock.calls[0]![0] };
  }

  it.each([
    ["source: https://x.com/Post_Owner/status/123?s=46", "author: [[]]"],
    ["url: https://mobile.twitter.com/Post_Owner/status/123/photo/1", "author: { name: null }"],
    ["source: https://www.x.com/Post_Owner/status/123", 'author: "null"'],
    ["source: https://twitter.com/Post_Owner/status/123", "author: false"],
  ])("uses the post account from %s when the shared author is unusable", async (url, author) => {
    const { fm, fields, system } = await clip(`${url}\n${author}`, { author: "Someone mentioned" }, "Thanks @another for the review.");
    expect(fm.author).toBe("@Post_Owner");
    expect(fields.author).toBe("@Post_Owner");
    expect(system).not.toContain("- author (");
  });

  it.each([
    ["x.com/i/status/123", "# Post by @Owner_1\nThanks @another for replying."],
    ["twitter.com/i/web/status/123", "Writer (@Owner_1) on Twitter: A new post"],
    ["x.com/i/article/123", "Writer (@Owner_1) / X\n\nAn article."],
  ])("recognizes a post heading when %s omits the handle", async (path, body) => {
    const { fm } = await clip(`source: https://${path}\nauthor: null`, {}, body);
    expect(fm.author).toBe("@Owner_1");
  });

  it("does not treat a prose mention as the byline of a handle-free X share", async () => {
    const { fm, system } = await clip("source: https://x.com/i/status/123", {}, "Thanks to Alice (@Alice) on X for the data.");
    expect(fm.author).toBe("Unknown author");
    expect(system).toContain("- author (");
  });

  it.each([
    ["author: { name: Alice }", "Alice"],
    ["author: [[Alice]]", "Alice"],
    ["author: null\nauthors: [Alice, Bob]", "Alice, Bob"],
    ["author: @Alice", "@Alice"],
  ])("prefers a supplied byline over the URL and model for %s", async (properties, author) => {
    const { fm, fields } = await clip(`source: https://x.com/Repost/status/123\n${properties}`, { author: "Model" });
    expect(fields.author).toBe(author);
    expect(fm.author).toBe(author);
  });

  it.each(["", "author: null", "author: [null]", "author: {}", "author: 42", 'author: "[[]]"', 'author: "N/A"'])(
    "uses a non-null default without inventing a byline for %s", async (properties) => {
      const { fm, fields } = await clip(properties, { author: null });
      expect(fm.author).toBe("Unknown author");
      expect(fields.author).toBe("Unknown author");
    },
  );

  it.each(["x.com/i/status/123", "x.com/i/web/status/123", "x.com/intent/tweet", "x.com.example.org/Fake/status/123", "twitter.com/user/status/invalid"])(
    "does not attribute routes, mentions or lookalike URLs to a user (%s)", async (path) => {
      const { fm } = await clip(`source: https://${path}`, {}, "Thanks @other for https://x.com/other/status/123.");
      expect(fm.author).toBe("Unknown author");
    },
  );

  it("uses the captured page byline on a URL-only share", async () => {
    const app = new App();
    const content = "https://example.org/review";
    const file = app.vault.seed("Clippings/Review.md", content);
    const result = await enrichCapture({
      ...deps(app, async () => JSON.stringify({ site: "Example", summary: "Results.", author: "Other" })),
      captureWeb: async () => ({ title: "Review", author: "Page byline", markdown: "The findings." }),
    }, { kind: "markdown", path: file.path, basename: file.basename, content });
    expect(result.record.fields.author).toBe("Page byline");
    expect(parseYaml((await app.vault.read(file)).split("---")[1]!).author).toBe("Page byline");
  });

  it("uses model authors when the clip has no byline", async () => {
    const { fm } = await clip("author: null", { author: null, authors: ["Alice", "Bob"] });
    expect(fm.author).toBe("Alice, Bob");
  });

  it("uses the video channel and supplies an author for dataset clips", async () => {
    expect((await clip("type: video\nchannel: Ocean Lab")).fm.author).toBe("Ocean Lab");
    expect((await clip("type: video\nchannel: null", { channel: null })).fm.author).toBe("Unknown author");
    expect((await clip("type: dataset")).fm.author).toBe("Unknown author");
  });

  it("preserves a byline entered while the model was working", async () => {
    const app = new App();
    const content = "---\ntitle: Review\nauthor: null\n---\nTest report.";
    const file = app.vault.seed("Clippings/Review.md", content);
    await enrichCapture(deps(app, async () => {
      await app.vault.modify(file, content.replace("author: null", "author: User byline"));
      return JSON.stringify({ site: "Example", summary: "Results." });
    }), { kind: "markdown", path: file.path, basename: file.basename, content });
    expect(parseYaml((await app.vault.read(file)).split("---")[1]!).author).toBe("User byline");
  });

  it("rejects a nested secret before repairing an author object", async () => {
    const app = new App();
    const content = `---\ntitle: Review\nauthor: { name: Alice, key: ${LEAK} }\n---\nTest report.`;
    const file = app.vault.seed("Clippings/Review.md", content);
    await expect(enrichCapture(deps(app, async () => JSON.stringify({ site: "Example", summary: "Results." })), {
      kind: "markdown", path: file.path, basename: file.basename, content,
    })).rejects.toThrow("fields.author: contains secret-bearing content");
    expect(await app.vault.read(file)).toBe(content);
  });

  it("accepts Web Clipper author lists without asking the model and preserves the YAML list", async () => {
    const app = new App();
    const content = [
      "---",
      "type: article",
      'title: "Making OpenClaw CI faster and 95% cheaper"',
      "author:",
      '  - "[[Alice]]"',
      '  - "Bob"',
      "site: Example",
      "source: https://example.com/openclaw-ci",
      "---",
      "",
      "CI runs dropped from 20 minutes to 1 minute.",
    ].join("\n");
    const file = app.vault.seed("Clippings/openclaw-ci.md", content);
    let system = "";
    const complete = async (sys: string) => {
      system = sys;
      return JSON.stringify({ summary: "How OpenClaw CI got much faster." });
    };

    const res = await enrichCapture(deps(app, complete), {
      kind: "markdown",
      path: file.path,
      basename: "openclaw-ci",
      content,
    });

    expect(system).not.toContain("- author (");
    const out = await app.vault.cachedRead(res.file);
    const fm = parseYaml(/^---\n([\s\S]*?)\n---/.exec(out)?.[1] ?? "") as Record<string, unknown>;
    expect(fm.author).toEqual(["[[Alice]]", "Bob"]);
    expect(fm.source_enriched).toBe(true);
    expect(fm.summary).toBe("How OpenClaw CI got much faster.");
  });

  it("replaces a blank Web Clipper author list with the extracted author", async () => {
    const app = new App();
    const content = [
      "---",
      "type: article",
      'title: "Blank author list"',
      "author:",
      '  - ""',
      "site: Example",
      "source: https://example.com/blank-author",
      "---",
      "",
      "Written by Jane Doe.",
    ].join("\n");
    const file = app.vault.seed("Clippings/blank-author.md", content);
    const complete = async () => JSON.stringify({ author: "Jane Doe", summary: "Summary text." });

    const res = await enrichCapture(deps(app, complete), {
      kind: "markdown",
      path: file.path,
      basename: "blank-author",
      content,
    });

    const out = await app.vault.cachedRead(res.file);
    const fm = parseYaml(/^---\n([\s\S]*?)\n---/.exec(out)?.[1] ?? "") as Record<string, unknown>;
    expect(fm.author).toBe("Jane Doe");
    expect(fm.source_enriched).toBe(true);
  });

  it("allows an optional null author list when the model also omits author", async () => {
    const app = new App();
    const content = [
      "---",
      "type: article",
      'title: "Null author list"',
      "author:",
      "  - null",
      "site: Example",
      "source: https://example.com/null-author",
      "---",
      "",
      "No author listed.",
    ].join("\n");
    const file = app.vault.seed("Clippings/null-author.md", content);
    const complete = async () => JSON.stringify({ author: null, summary: "Summary text." });

    const res = await enrichCapture(deps(app, complete), {
      kind: "markdown",
      path: file.path,
      basename: "null-author",
      content,
    });

    const out = await app.vault.cachedRead(res.file);
    const fm = parseYaml(/^---\n([\s\S]*?)\n---/.exec(out)?.[1] ?? "") as Record<string, unknown>;
    expect(fm.source_enriched).toBe(true);
    expect(fm.summary).toBe("Summary text.");
  });

  it("still rejects raw secrets inside an author list", async () => {
    const app = new App();
    const content = [
      "---",
      "type: article",
      'title: "Secret in author"',
      "author:",
      `  - "${LEAK}"`,
      "site: Example",
      "source: https://example.com/secret-author",
      "---",
      "",
      "Body text.",
    ].join("\n");
    const file = app.vault.seed("Clippings/secret-author.md", content);
    const complete = async () => JSON.stringify({ summary: "Summary text." });

    await expect(
      enrichCapture(deps(app, complete), {
        kind: "markdown",
        path: file.path,
        basename: "secret-author",
        content,
      }),
    ).rejects.toThrow("fields.author: contains secret-bearing content");
    expect(await app.vault.cachedRead(file as TFile)).toBe(content);
  });

  it("accepts a single string value for the string[] authors property", async () => {
    const app = new App();
    const content = [
      "---",
      "type: article",
      'title: "Single authors string"',
      'authors: "Jane Doe, John Smith"',
      "site: Example",
      "source: https://example.com/single-authors",
      "---",
      "",
      "Body text.",
    ].join("\n");
    const file = app.vault.seed("Clippings/single-authors.md", content);
    let system = "";
    const complete = async (sys: string) => {
      system = sys;
      return JSON.stringify({ summary: "Summary text." });
    };

    const res = await enrichCapture(deps(app, complete), {
      kind: "markdown",
      path: file.path,
      basename: "single-authors",
      content,
    });

    expect(system).not.toContain("- authors (");
    const out = await app.vault.cachedRead(res.file);
    const fm = parseYaml(/^---\n([\s\S]*?)\n---/.exec(out)?.[1] ?? "") as Record<string, unknown>;
    expect(fm.source_enriched).toBe(true);
    expect(fm.summary).toBe("Summary text.");
  });
});
