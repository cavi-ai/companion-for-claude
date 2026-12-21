import { App, clearNotices, getNoticeMessages, getNotices } from "obsidian";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { UtilityUnavailableError } from "../src/providers/endpointPolicy";
import { DEFAULT_SETTINGS } from "../src/types";
import type { EnrichOutcomeLike } from "../src/research/triage";
import { buildPlugin } from "./fakes/plugin";

function harness(outcomes: Record<string, EnrichOutcomeLike>) {
  const app = new App();
  app.vault.seed("Clippings/a.md", "Alpha body", { frontmatter: { title: "Alpha" } });
  app.vault.seed("Clippings/b.md", "Beta body", { frontmatter: { title: "Beta" } });
  const runEnrich = vi.fn(async (file: { path: string }) => outcomes[file.path] ?? ({ status: "enriched" } as const));
  const complete = vi.fn(async (_role: string, _req: { user: string }) => ({
    text: JSON.stringify({ groups: [{ theme: "Alpha theme", summary: "", researchIdea: "", paths: ["Clippings/a.md"] }] }),
  }));
  const plugin = buildPlugin({
    settings: { ...DEFAULT_SETTINGS, sourceInboxFolder: "Clippings", clipOrganizedFolder: "Library" },
    enrichment: () => ({ runEnrich, markEnrichRecentlyWritten: vi.fn() }),
    router: () => ({ complete, resolve: () => ({ provider: { id: "anthropic" } }) }),
  }, app);
  const triage = () => (plugin as unknown as { triageClippings(folder?: string): Promise<void> }).triageClippings("Clippings");
  return { plugin, triage, runEnrich, complete };
}

beforeEach(() => clearNotices());

describe("finding research themes", () => {
  it("keeps pending work in activity without a persistent progress toast", async () => {
    const { plugin, triage, runEnrich } = harness({});
    let release!: (outcome: EnrichOutcomeLike) => void;
    runEnrich.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    const task = triage();
    try {
      await vi.waitFor(() => expect(release).toBeTypeOf("function"));
      expect(getNotices().some((notice) => notice.timeout === 0)).toBe(false);
      expect(plugin.activity.snapshot().records).toEqual([expect.objectContaining({ state: "running", title: expect.stringContaining("Finding themes") })]);
    } finally {
      release({ status: "enriched" });
      await task;
    }
    expect(plugin.activity.snapshot().records[0]?.state).toBe("succeeded");
    plugin.activity.dispose();
  });

  it("retains a failed task in activity after the error notification", async () => {
    const { plugin, triage, runEnrich } = harness({});
    runEnrich.mockRejectedValueOnce(new Error("Provider disconnected"));
    await triage();
    expect(plugin.activity.snapshot().records[0]).toMatchObject({ state: "needs-attention", technicalDetails: "Provider disconnected" });
    expect(getNoticeMessages().some((message) => message.includes("Provider disconnected"))).toBe(true);
    plugin.activity.dispose();
  });
  it("keeps going past a failed clip and leaves it out of the model payload", async () => {
    const { triage, complete } = harness({ "Clippings/b.md": { status: "failed", error: new Error("boom") } });

    await triage();

    expect(complete).toHaveBeenCalledOnce();
    const user = complete.mock.calls[0]![1].user;
    expect(user).toContain("Clippings/a.md");
    expect(user).not.toContain("Clippings/b.md");
    expect(getNoticeMessages().some((m) => /^Themes: 1 theme across 1 clipping.*\(1 skipped: could not enrich\)$/.test(m))).toBe(true);
  });

  it("continues past an empty clip and leaves it out of the model payload", async () => {
    const { triage, runEnrich, complete } = harness({ "Clippings/b.md": { status: "skipped", reason: "b is empty." } });

    await triage();

    expect(runEnrich).toHaveBeenCalledTimes(2);
    expect(complete).toHaveBeenCalledOnce();
    const user = complete.mock.calls[0]![1].user;
    expect(user).toContain("Clippings/a.md");
    expect(user).not.toContain("Clippings/b.md");
  });

  it("denied utility fallback stops before any model call", async () => {
    const denial = new UtilityUnavailableError("Consent declined", {
      state: "unavailable-without-Claude", backend: "ollama", endpoint: "http://127.0.0.1:11434", reason: "fallback-denied",
    });
    const { triage, runEnrich, complete } = harness({ "Clippings/a.md": { status: "failed", error: denial } });

    await triage();

    expect(runEnrich).toHaveBeenCalledTimes(1);
    expect(complete).not.toHaveBeenCalled();
    expect(getNoticeMessages()).toContain("Finding themes stopped — Consent declined");
  });
});
