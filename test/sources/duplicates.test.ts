import { describe, expect, it } from "vitest";
import { findDuplicateGroups, keeperRename, type DuplicateCandidate } from "../../src/sources/duplicates";

const note = (path: string, body: string, extra: Partial<DuplicateCandidate> = {}): DuplicateCandidate => ({ path, body, createdAt: 1, ...extra });
const ARXIV = "DeFormer separates a stereo music mixture into 12 instrument group stems. On the held-out set it reaches 6.59 dB mean cSDR over 12 targets.";

describe("findDuplicateGroups", () => {
  it("groups repeat clips that share a title and a copy suffix, keeping the fullest one", () => {
    const dir = "Library/audio-signal-processing/DeFormer Latent-Based Music Source Separation Beyond Four Stems";
    const title = "DeFormer: Latent-Based Music Source Separation Beyond Four Stems";
    const groups = findDuplicateGroups([
      note(`${dir}.md`, "## DeFormer\n\nLatent-Based Music Source Separation Beyond Four Stems", { title, createdAt: 1 }),
      note(`${dir} 2.md`, "## DeFormer\n\nLatent-Based Music Source Separation Beyond Four Stems", { title, createdAt: 3 }),
      note(`${dir} 3.md`, ARXIV, { title, createdAt: 2 }),
      note("Library/audio-signal-processing/Audio Embeddings.md", "Vectors for sound."),
    ]);
    expect(groups).toEqual([{ keep: `${dir} 3.md`, duplicates: [`${dir} 2.md`, `${dir}.md`], reason: "same title" }]);
  });

  it("groups clips of the same source URL under different names", () => {
    const groups = findDuplicateGroups([
      note("Clippings/Sentinel.md", "A tool.", { url: "https://example.com/sentinel/" }),
      note("Clippings/Sentinel, a monitoring tool.md", "A monitoring tool.", { url: "https://example.com/sentinel#intro" }),
    ]);
    expect(groups).toEqual([{ keep: "Clippings/Sentinel, a monitoring tool.md", duplicates: ["Clippings/Sentinel.md"], reason: "same source" }]);
  });

  it("groups identical bodies and prefers the name without a copy suffix", () => {
    const groups = findDuplicateGroups([note("Notes/Plan 2.md", ARXIV), note("Notes/Other name.md", ARXIV), note("Notes/Plan.md", ARXIV)]);
    expect(groups).toEqual([{ keep: "Notes/Other name.md", duplicates: ["Notes/Plan 2.md", "Notes/Plan.md"], reason: "same content" }]);
  });

  it.each([
    ["https://example.com/documents/A", "https://example.com/documents/a"],
    ["https://example.com/documents?key=A", "https://example.com/documents?key=a"],
    ["https://example.com/documents?key=A/", "https://example.com/documents?key=A"],
  ])("keeps distinct URL paths and queries apart (%s, %s)", (first, second) => {
    expect(findDuplicateGroups([
      note("First.md", "First clip.", { url: first }),
      note("Second.md", "Second clip.", { url: second }),
    ])).toEqual([]);
  });

  it.each(["    run(task)", "  run(Task)"])("preserves code differences in exact body matches (%s)", (line) => {
    const body = `${ARXIV}\n\n\`\`\`js\n  run(task)\n\`\`\``;
    expect(findDuplicateGroups([
      note("First.md", body),
      note("Second.md", body.replace("  run(task)", line)),
    ])).toEqual([]);
  });

  it("requires direct evidence between each copy and its keeper", () => {
    const url = "https://example.com/topic";
    expect(findDuplicateGroups([
      note("Topic.md", "An independent note.", { title: "Topic" }),
      note("Topic 2.md", "A short clip.", { title: "Topic", url }),
      note("Clipping.md", "The full clipping with a longer body.", { url }),
    ])).toEqual([{ keep: "Clipping.md", duplicates: ["Topic 2.md"], reason: "same source" }]);

    expect(findDuplicateGroups([
      note("Topic.md", "A short note.", { title: "Topic" }),
      note("Topic 2.md", "The full clipping with a longer body.", { title: "Topic", url }),
      note("Clipping.md", "A short clip.", { url }),
    ])).toEqual([{ keep: "Topic 2.md", duplicates: ["Clipping.md", "Topic.md"], reason: "mixed" }]);
  });

  it("leaves numbered notes with different content, timestamps, and same titles in other folders apart", () => {
    expect(findDuplicateGroups([
      note("Book/Chapter 2.md", "The storm reaches the harbour and the crew scatters."),
      note("Book/Chapter 3.md", "Years later a letter arrives from the old captain."),
      note("Claude/Optimize/Tag merges 2026-10-15 1834.md", "Merged ai into ai-models."),
      note("Claude/Optimize/Tag merges 2026-10-15 1910.md", "Merged ai into ai-models."),
      note("Project A/Introduction.md", "Scope of project A.", { title: "Introduction" }),
      note("Project B/Introduction.md", "Scope of project B.", { title: "Introduction" }),
    ])).toEqual([]);
  });
});

describe("keeperRename", () => {
  it("drops the copy suffix only when the clean name is free", () => {
    expect(keeperRename("Library/x/Paper 3.md", () => false)).toBe("Library/x/Paper.md");
    expect(keeperRename("Library/x/Paper 3.md", (path) => path === "Library/x/Paper.md")).toBeUndefined();
    expect(keeperRename("Library/x/Paper.md", () => false)).toBeUndefined();
  });
});
