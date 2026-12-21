import { App, clearNotices, getLastOpenedModal, getNoticeMessages, TFolder, type TFile } from "obsidian";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ActivityStore } from "../../src/activity/store";
import { ClippingsController } from "../../src/sources/clippings";
import { EnrichmentQualityError } from "../../src/sources/enrichmentQuality";
import { UtilityUnavailableError } from "../../src/providers/endpointPolicy";
import { DEFAULT_SETTINGS } from "../../src/types";

function controller(app: App, reply: unknown[], enrichAutoApply: boolean): ClippingsController {
  const settings = { ...structuredClone(DEFAULT_SETTINGS), enrichAutoApply, sourceInboxFolder: "Clippings", clipOrganizedFolder: "Library" };
  return new ClippingsController({
    app,
    settings: () => settings,
    activity: () => new ActivityStore(),
    enrichment: () => ({}) as never,
    router: () => ({ complete: async () => ({ text: JSON.stringify(reply) }) }) as never,
    diagnostics: () => ({ log: () => {} }) as never,
    providerErrorHint: () => null,
  });
}

const folderOf = (path: string, children: TFile[]): TFolder => Object.assign(new TFolder(path), { children });

beforeEach(() => clearNotices());

describe("organize auto-apply", () => {
  it("asks for review when auto-apply is off and moves without it when on, leaving misc moves unapplied", async () => {
    const app = new App();
    const garden = app.vault.seed("Notes/a.md", "Tomatoes and basil.");
    const stray = app.vault.seed("Notes/b.md", "Unsorted.");
    const reply = [{ path: "Notes/a.md", domain: "garden" }, { path: "Notes/b.md", domain: "misc" }];
    await controller(app, reply, false).organizeFolder(folderOf("Notes", [garden, stray]));
    const review = getLastOpenedModal();
    expect(review?.titleEl.textContent).toBe("Organize 2 clippings");
    review?.close();
    expect(garden.path).toBe("Notes/a.md");

    await controller(app, reply, true).organizeFolder(folderOf("Notes", [garden, stray]));
    expect(getLastOpenedModal()).toBe(review);
    expect(garden.path).toBe("Notes/garden/a.md");
    expect(stray.path).toBe("Notes/b.md");
    expect(getNoticeMessages()).toEqual(["Organized 1 note into Notes/ subfolders."]);
  });

  it("files enriched clippings without the review", async () => {
    const app = new App();
    const opened = getLastOpenedModal();
    const clip = app.vault.seed("Clippings/x.md", "---\nsource_enriched: true\ntitle: Garden tips\nsummary: Tips.\n---\n\nBody.");
    const organize = controller(app, [{ path: "Clippings/x.md", domain: "garden" }], true);
    await organize.organizeClippings();
    expect(getLastOpenedModal()).toBe(opened);
    expect(clip.path).toBe("Library/garden/Garden tips.md");
    expect(getNoticeMessages()).toEqual(["Organized 1 clipping into Library/."]);
  });

  it("organizes only successfully enriched clips even when cache entries are stale", async () => {
    const app = new App();
    const bad = app.vault.seed("Clippings/bad.md", "Bad clip.", { frontmatter: { source_enriched: true, title: "Old title" } });
    const good = app.vault.seed("Clippings/good.md", "Good clip.");
    const settings = { ...structuredClone(DEFAULT_SETTINGS), enrichAutoApply: true, sourceInboxFolder: "Clippings", clipOrganizedFolder: "Library" };
    const enrichFile = async (file: TFile) => {
      if (file.path === bad.path) {
        return { status: "failed" as const, error: new EnrichmentQualityError(["fields.author: expected string"]) };
      }
      await app.vault.modify(file, "---\nsource_enriched: true\ntitle: Good tips\nsummary: Helpful.\n---\n\nGood clip.");
      return { status: "enriched" as const };
    };
    const complete = vi.fn(async (_role: string, _req: { user: string }) => ({
      text: JSON.stringify([{ path: good.path, domain: "garden" }, { path: bad.path, domain: "garden" }]),
    }));
    const organize = new ClippingsController({
      app,
      settings: () => settings,
      activity: () => new ActivityStore(),
      enrichment: () => ({ enrichFile }) as never,
      router: () => ({ complete }) as never,
      diagnostics: () => ({ log: () => {} }) as never,
      providerErrorHint: () => null,
    });

    await organize.organizeClippings();

    expect(bad.path).toBe("Clippings/bad.md");
    expect(good.path).toBe("Library/garden/Good tips.md");
    expect(complete.mock.calls[0]?.[1].user).toContain("Helpful.");
    expect(complete.mock.calls[0]?.[1].user).not.toContain("Clippings/bad.md");
    expect(getNoticeMessages().at(-1)).toBe("Organized 1 clipping into Library/. 1 clip couldn't be enriched and stayed in Clippings/.");
  });

  it("still aborts organizing immediately on UtilityUnavailableError", async () => {
    const app = new App();
    const first = app.vault.seed("Clippings/first.md", "First.");
    const second = app.vault.seed("Clippings/second.md", "Second.");
    const settings = { ...structuredClone(DEFAULT_SETTINGS), enrichAutoApply: true, sourceInboxFolder: "Clippings", clipOrganizedFolder: "Library" };
    let calls = 0;
    const enrichFile = async () => {
      calls++;
      return {
        status: "failed" as const,
        error: new UtilityUnavailableError("Utility backend unavailable", {
          state: "unavailable-without-Claude",
          backend: "ollama",
          reason: "mobile-loopback",
        }),
      };
    };
    const organize = new ClippingsController({
      app,
      settings: () => settings,
      activity: () => new ActivityStore(),
      enrichment: () => ({ enrichFile }) as never,
      router: () => ({ complete: async () => ({ text: "[]" }) }) as never,
      diagnostics: () => ({ log: () => {} }) as never,
      providerErrorHint: () => null,
    });

    await organize.organizeClippings();

    expect(calls).toBe(1);
    expect(first.path).toBe("Clippings/first.md");
    expect(second.path).toBe("Clippings/second.md");
    expect(getNoticeMessages().at(-1)).toBe("Organizing stopped — Utility backend unavailable");
  });

  it("protects the running Activity card and reuses it on retry", async () => {
    const app = new App();
    app.vault.seed("Clippings/clip.md", "Clip.");
    const activity = new ActivityStore();
    const settings = { ...structuredClone(DEFAULT_SETTINGS), enrichAutoApply: true, sourceInboxFolder: "Clippings", clipOrganizedFolder: "Library" };
    const failure = { status: "failed" as const, error: new EnrichmentQualityError(["fields.author: expected string"]) };
    let finishEnrichment!: (result: typeof failure) => void;
    const enrichFile = vi.fn(async () => failure)
      .mockImplementationOnce(() => new Promise((resolve) => { finishEnrichment = resolve; }));
    const organize = new ClippingsController({
      app,
      settings: () => settings,
      activity: () => activity,
      enrichment: () => ({ enrichFile }) as never,
      router: () => ({ complete: async () => ({ text: "[]" }) }) as never,
      diagnostics: () => ({ log: () => {} }) as never,
      providerErrorHint: () => null,
    });

    const pending = organize.organizeClippings();
    await vi.waitFor(() => expect(finishEnrichment).toBeTypeOf("function"));
    try {
      await organize.organizeClippings();
      expect(enrichFile).toHaveBeenCalledOnce();
      expect(activity.snapshot().records[0]).toMatchObject({ id: "clippings:organize", state: "running" });
    } finally {
      finishEnrichment(failure);
      await pending;
    }
    await organize.organizeClippings();

    expect(enrichFile).toHaveBeenCalledTimes(2);
    const records = activity.snapshot().records;
    expect(records).toHaveLength(1);
    expect(records[0]?.id).toBe("clippings:organize");
    expect(records[0]?.state).toBe("needs-attention");
    expect(records[0]?.recovery).toEqual([]);
  });
});
