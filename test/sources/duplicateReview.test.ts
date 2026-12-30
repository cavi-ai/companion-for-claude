import { App, clearNotices, getLastOpenedModal, getNoticeMessages, TFolder, type FakeElement, type TFile } from "obsidian";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ActivityStore } from "../../src/activity/store";
import { ClippingsController } from "../../src/sources/clippings";
import { reviewDuplicates } from "../../src/sources/duplicateReview";
import { DEFAULT_SETTINGS } from "../../src/types";
import { DuplicateReviewModal } from "../../src/view/DuplicateReviewModal";

const DIR = "Library/audio-signal-processing";
const clip = (summary: string, body: string): string =>
  `---\ntitle: "DeFormer: Latent-Based Music Source Separation Beyond Four Stems"\nsummary: ${summary}\nsource_enriched: true\n---\n${body}`;

function seedCopies(app: App): TFile[] {
  return [
    app.vault.seed(`${DIR}/DeFormer.md`, clip("A latent approach.", "## DeFormer\n\nLatent-Based Music Source Separation")),
    app.vault.seed(`${DIR}/DeFormer 2.md`, clip("A latent approach, title only.", "## DeFormer\n\nLatent-Based Music Source Separation")),
    app.vault.seed(`${DIR}/DeFormer 3.md`, clip("Splits mixtures into 12 stems.", "DeFormer separates a stereo mixture into 12 instrument stems and beats four retrained baselines by 1.06 dB cSDR.")),
    app.vault.seed(`${DIR}/Audio Embeddings.md`, "Vectors for sound."),
  ];
}

beforeEach(() => clearNotices());

describe("reviewDuplicates", () => {
  it("trashes the accepted copies, renames the kept note to the clean name, and returns what is left", async () => {
    const app = new App();
    const [, , full, other] = seedCopies(app);
    const ask = vi.fn(async (groups) => groups);
    const left = await reviewDuplicates(app, app.vault.getMarkdownFiles(), ask);
    expect(ask.mock.calls[0]?.[0]).toEqual([{ keep: `${DIR}/DeFormer 3.md`, duplicates: [`${DIR}/DeFormer 2.md`, `${DIR}/DeFormer.md`], reason: "same title" }]);
    expect(app.vault.trashed).toEqual([`${DIR}/DeFormer 2.md`, `${DIR}/DeFormer.md`]);
    expect(full!.path).toBe(`${DIR}/DeFormer.md`);
    expect(left).toEqual([full, other]);
    expect(getNoticeMessages()).toEqual(["Moved 2 duplicate notes to trash. Renamed 1 kept note."]);
  });

  it("keeps every note when the review is dismissed", async () => {
    const app = new App();
    const files = seedCopies(app);
    expect(await reviewDuplicates(app, files, async () => null)).toEqual(files);
    expect(app.vault.trashed).toEqual([]);
  });

  it.each(["replace", "edit"])("preserves a checked note that changes during review (%s)", async (change) => {
    const app = new App();
    const [original, copy, keeper] = seedCopies(app);
    const changed = (await app.vault.read(original!)).replace("## DeFormer", "## Revised!");
    const left = await reviewDuplicates(app, app.vault.getMarkdownFiles(), async (groups) => {
      if (change === "replace") app.vault.seed(original!.path, changed);
      else await app.vault.modify(original!, changed);
      return groups;
    });

    expect(app.vault.trashed).toEqual([copy!.path]);
    expect(keeper!.path).toBe(`${DIR}/DeFormer 3.md`);
    const live = app.vault.getMarkdownFiles().find((file) => file.path === original!.path)!;
    expect(await app.vault.read(live)).toBe(changed);
    expect(left).toContain(keeper);
  });

  it.each(["remove", "edit"])("keeps all selected copies when their keeper changes (%s)", async (change) => {
    const app = new App();
    const [first, second, keeper] = seedCopies(app);
    const left = await reviewDuplicates(app, app.vault.getMarkdownFiles(), async (groups) => {
      if (change === "remove") await app.fileManager.trashFile(keeper!);
      else await app.vault.modify(keeper!, (await app.vault.read(keeper!)).replace("DeFormer", "Revised!"));
      return groups;
    });

    expect(left).toEqual(expect.arrayContaining([first, second]));
    expect(app.vault.trashed).toEqual(change === "remove" ? [keeper!.path] : []);
  });

  it("uses article URLs instead of a shared publication label", async () => {
    const app = new App();
    const clip = (slug: string, body: string) => `---\nsource: Reuters\nurl: https://example.com/${slug}\n---\n${body}`;
    const first = app.vault.seed("First.md", clip("first", "First article with the full content."));
    const repeated = app.vault.seed("Repeat.md", clip("first", "First article."));
    const other = app.vault.seed("Other.md", clip("other", "A different article from the same publication."));

    expect(await reviewDuplicates(app, [first, repeated, other], async (groups) => groups)).toEqual([first, other]);
    expect(app.vault.trashed).toEqual([repeated.path]);
  });

  it("keeps a meaningful number in a keeper's filename", async () => {
    const app = new App();
    const frontmatter = "---\nsource: https://example.com/apollo\n---\n";
    const keeper = app.vault.seed("Apollo 11.md", `${frontmatter}The complete story of the first Moon landing.`);
    const copy = app.vault.seed("Moon landing clip.md", `${frontmatter}A short clip.`);

    expect(await reviewDuplicates(app, [keeper, copy], async (groups) => groups)).toEqual([keeper]);
    expect(keeper.path).toBe("Apollo 11.md");
  });

  it("reviews readable copies even when one scan read fails", async () => {
    const app = new App();
    const files = seedCopies(app);
    const read = app.vault.cachedRead.bind(app.vault);
    vi.spyOn(app.vault, "cachedRead").mockImplementation((file) =>
      file === files[3] ? Promise.reject(new Error("Read interrupted")) : read(file),
    );

    expect(await reviewDuplicates(app, files, async (groups) => groups)).toEqual(files.slice(2));
    expect(app.vault.trashed).toHaveLength(2);
  });
});

it("shows a keeper rename only while the copy occupying that name is selected", () => {
  const modal = new DuplicateReviewModal(new App(), [{
    keep: "Note 4.md", duplicates: ["Note.md", "Note 2.md", "Note 3.md"], reason: "same title",
  }], () => {});
  modal.open();
  const content = modal.contentEl as unknown as FakeElement;
  const preview = content.querySelector(".cc-organize-to")!;
  const [cleanName, numberedCopy] = content.querySelectorAll("input") as Array<FakeElement & { checked: boolean }>;
  expect(preview.textContent).toBe("→ Note.md");

  cleanName!.checked = false;
  cleanName!.dispatchEvent({ type: "change" });
  expect(numberedCopy!.checked).toBe(true);
  expect(preview.style.display).toBe("none");

  cleanName!.checked = true;
  cleanName!.dispatchEvent({ type: "change" });
  expect(preview.style.display).toBeUndefined();
  modal.close();
});

describe("folder organize", () => {
  it("reviews duplicates before planning moves, even with auto-apply on", async () => {
    const app = new App();
    const files = seedCopies(app);
    const complete = vi.fn(async () => ({ text: JSON.stringify([{ path: `${DIR}/DeFormer 3.md`, domain: "separation" }, { path: `${DIR}/Audio Embeddings.md`, domain: "features" }]) }));
    const settings = { ...structuredClone(DEFAULT_SETTINGS), enrichAutoApply: true };
    const organize = new ClippingsController({
      app,
      settings: () => settings,
      activity: () => new ActivityStore(),
      enrichment: () => ({}) as never,
      router: () => ({ complete }) as never,
      diagnostics: () => ({ log: () => {} }) as never,
      providerErrorHint: () => null,
    });
    const run = organize.organizeFolder(Object.assign(new TFolder(), { path: DIR, children: files }));
    await vi.waitFor(() => expect(getLastOpenedModal()?.titleEl.textContent).toBe("2 duplicate notes"));
    expect(complete).not.toHaveBeenCalled();
    const modal = getLastOpenedModal() as unknown as { contentEl: FakeElement };
    modal.contentEl.querySelectorAll("button").find((button) => button.textContent === "Move selected to trash")!.dispatchEvent({ type: "click" });
    await run;
    expect(app.vault.trashed).toHaveLength(2);
    expect(complete.mock.calls).toHaveLength(1);
    expect(JSON.stringify(complete.mock.calls[0])).not.toContain("DeFormer 2.md");
    expect(files[2]!.path).toBe(`${DIR}/separation/DeFormer.md`);
  });
});
