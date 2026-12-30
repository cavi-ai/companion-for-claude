import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("obsidian", async (importOriginal) => ({
  ...await importOriginal<typeof import("obsidian")>(),
  PluginSettingTab: class {},
}));

import type ClaudeCompanionPlugin from "../../src/main";
import { DEFAULT_SETTINGS } from "../../src/types";
import { buildPlugin } from "../fakes/plugin";
import type { EnrichDeps } from "../../src/sources/enrich";
import { App, clearNotices, FakeElement, getLastOpenedModal, getNoticeMessages, getNotices, Platform, TFile, TFolder, WorkspaceLeaf } from "obsidian";
import { ChoiceModal } from "../../src/view/ChoiceModal";
import { ProviderRouter, type ProviderSelection } from "../../src/providers/router";
import { AnthropicProvider } from "../../src/providers/anthropic";
import { InboxView, INBOX_VIEW_TYPE } from "../../src/view/InboxView";
import { summarizeAndTag } from "../../src/indexing/autoTagger";
import { OrganizeReviewModal } from "../../src/view/OrganizeReviewModal";
import { SourceEnrichmentController } from "../../src/sources/controller";
import * as youtube from "../../src/living/youtube";
import { optimizeFeature } from "../fakes/view";
import { CHOSEN_MODEL } from "../fakes/modelCatalogs";

interface PrivateEnrich {
  triageClippings(): Promise<void>;
}

interface PrivateNoteFlows {
  buildEnrichProposal(file: TFile, content: string, options: { rename: boolean; frontmatter: boolean; links: boolean; lint: boolean; autoApply: boolean }): Promise<{ proposal: unknown }>;
}

function controllerHarness(
  completeResolved: ReturnType<typeof vi.fn>,
  overrides: Partial<ConstructorParameters<typeof SourceEnrichmentController>[0]> = {},
): SourceEnrichmentController {
  const settings = { ...DEFAULT_SETTINGS };
  return new SourceEnrichmentController({
    settings: () => settings,
    saveSettings: async () => {},
    resolveTags: (tags) => tags,
    isMobile: false,
    mobileSourceNoteMaxBytes: 5 * 1024 * 1024,
    enrichApp: undefined as never,
    vault: { cachedRead: async () => "" },
    activity: () => ({ start: vi.fn(() => "a"), finish: vi.fn(), fail: vi.fn() }) as never,
    enrichDiagnostics: () => ({ log: vi.fn() }) as never,
    router: () => ({ utilitySelection: async () => ({}), completeResolved }) as never,
    suspendReindex: () => () => {},
    isUtilityLifecycleActive: () => true,
    assertUtilityLifecycleActive: () => {},
    utilityLifecycleEnded: () => false,
    utilityLifecycleGeneration: () => 0,
    onEnrichQueueIdle: () => {},
    notice: () => {},
    openChoiceModal: () => ({ close() {} }),
    ...overrides,
  });
}

function enrichmentController(plugin: ClaudeCompanionPlugin): SourceEnrichmentController {
  return (plugin as unknown as { enrichment(): SourceEnrichmentController }).enrichment();
}

async function resolvedEnrichDeps(plugin: ClaudeCompanionPlugin): Promise<EnrichDeps> {
  const selection = await plugin.router().utilitySelection();
  return enrichmentController(plugin).buildEnrichDeps(selection);
}

function selection(): ProviderSelection {
  return {
    provider: { id: "ollama", label: "Ollama" } as ProviderSelection["provider"],
    model: "utility-model",
  };
}

function mobilePlugin(overrides: Partial<typeof DEFAULT_SETTINGS> = {}): {
  app: App;
  file: TFile;
  plugin: ClaudeCompanionPlugin;
  router: ProviderRouter;
} {
  const app = new App();
  const file = app.vault.seed("Clippings/private.md", "Private note content.");
  app.workspace = {
    getLeaf: () => ({ openFile: async () => undefined }),
    getLeavesOfType: () => [],
  } as never;
  const plugin = buildPlugin({
    settings: {
      ...DEFAULT_SETTINGS,
      apiKey: "sk-ant-api-test",
      sourceCaptureConsent: "allow",
      utilityBackend: "ollama",
      ollamaHost: "http://localhost:11434",
      ...overrides,
    },
    enrichTimers: new Map<string, number>(),
    enrichRecentlyWritten: new Set<string>(),
    enrichRecentlyWrittenExpiryTimers: new Map<string, number>(),
  }, app);
  const router = plugin.router();
  return { app, file, plugin, router };
}

function choose(label: string): void {
  const modal = getLastOpenedModal();
  const button = (modal?.contentEl as unknown as FakeElement | undefined)
    ?.querySelectorAll("button")
    .find((candidate) => candidate.textContent === label);
  expect(button).toBeDefined();
  button?.dispatchEvent({ type: "click" });
}

async function settle(turns = 8): Promise<void> {
  for (let turn = 0; turn < turns; turn++) await Promise.resolve();
}

async function saveHarnessSettings(plugin: ClaudeCompanionPlugin): Promise<void> {
  Object.assign(plugin as unknown as Record<string, unknown>, {
    persist: async () => undefined,
    refreshViews: () => undefined,
    syncMcpServer: async () => undefined,
  });
  await plugin.saveSettings();
}

function latestEnrichmentActivityMessage(plugin: ClaudeCompanionPlugin): string {
  const record = plugin.activity.snapshot().records.find(({ kind }) => kind === "source-enrichment");
  return [record?.technicalDetails, ...(record?.details.map(({ message }) => message) ?? [])]
    .filter(Boolean)
    .join("\n");
}

afterEach(() => {
  Platform.isMobile = false;
  Platform.isDesktop = true;
  clearNotices();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("source enrichment wiring", () => {
  it.each([
    "https://www.youtube.com/watch?v=abc123XYZ00&list=playlist#details",
    "https://youtu.be/abc123XYZ00?si=share-code",
  ])("sends only the video ID in the caption request from %s", async (url) => {
    const fetchHtml = vi.fn(async () => "");
    await youtube.fetchVideoTranscript(url, {
      fetchHtml,
      parseHtml: () => { throw new Error("No HTML to parse"); },
      fetch: vi.fn(),
    });
    expect(fetchHtml).toHaveBeenCalledExactlyOnceWith("https://www.youtube.com/watch?v=abc123XYZ00");
  });

  it("keeps automatic YouTube requests separate from utility model approval", async () => {
    vi.stubGlobal("DOMParser", class {});
    const { app, plugin, router } = mobilePlugin();
    const captions = vi.spyOn(youtube, "fetchVideoTranscript").mockResolvedValue({
      segments: [{ start: 0, text: "Tides." }, { start: 30, text: "Waves." }], chapters: [],
    });
    const content = "---\ntype: video\nsource: https://youtu.be/abc123XYZ00\ntitle: Tide Talk\nchannel: Ocean Lab\n---\nOcean Lab talk.";
    vi.spyOn(router, "completeResolved").mockImplementation(async (selected, request) => ({
      provider: selected.provider,
      text: request.user.includes("<transcript>")
        ? JSON.stringify({ summary: "Tides and waves.", chapters: [{ start: "0:00", title: "Tides" }] })
        : JSON.stringify({ summary: "Ocean Lab talk." }),
    }));
    try {
      const controller = enrichmentController(plugin);
      const enrich = async (name: string, body = content) => {
        const file = app.vault.seed(`Clippings/${name}.md`, body);
        expect(await controller.enrichFile(file, false, "automatic")).toEqual({ status: "enriched" });
        return app.vault.read(file);
      };
      expect(await enrich("Basic")).toContain("summary: Ocean Lab talk.");
      expect(await enrich("Embedded", content + "\n**0:00** · Tides.\n**0:30** · Waves.")).toContain("transcript_summary: Tides and waves.");
      expect(captions).not.toHaveBeenCalled();
      plugin.settings.sourceFetchYoutubeCaptions = true;
      expect(await enrich("Approved")).toContain("transcript_summary: Tides and waves.");
      plugin.settings.sourceFetchYoutubeCaptions = false;
      expect(await enrich("Revoked")).not.toContain("transcript_summary:");
      expect(captions).toHaveBeenCalledTimes(1);
    } finally {
      plugin.onunload();
      vi.unstubAllGlobals();
    }
  });

  it.each(["next section", "repair", "final write"])("stops a living chapter map at unload before the %s", async (step) => {
    const { app, plugin, router } = mobilePlugin({ utilityBackend: "claude" });
    const first = step === "next section" ? "Tides. ".repeat(3500) : "Tides.";
    const original = `---\ntype: video\n---\n**0:00** · ${first}\n**0:30** · Waves.`;
    const file = app.vault.seed("Sources/Tide Talk.md", original, { frontmatter: { type: "video" } });
    const reply = JSON.stringify({ summary: "Tides and waves.", chapters: [{ start: "0:00", title: "Tides" }] });
    const complete = vi.spyOn(router.anthropic, "complete").mockResolvedValue(reply).mockImplementationOnce(async () => {
      plugin.onunload();
      plugin.utilityRouting().start();
      return step === "repair" ? "invalid" : reply;
    });

    await plugin.livingSources().open(file);
    expect(complete).toHaveBeenCalledTimes(1);
    expect(await app.vault.read(file)).toBe(original);
    expect(app.vault.getMarkdownFiles().some((f) => f.path.includes("Living views/"))).toBe(false);
  });

  it.each([true, false])("respects auto-enrichment (%s) for a queued YouTube clip", async (enabled) => {
    vi.useFakeTimers();
    const app = new App();
    const content = [
      "---",
      "type: video",
      "source: https://youtu.be/abc123XYZ00",
      "title: Tide Talk",
      "channel: Ocean Lab",
      "---",
      "A talk from Ocean Lab.",
    ].join("\n");
    const file = app.vault.seed("Clippings/Tide Talk.md", content);
    const settings = { ...DEFAULT_SETTINGS, sourceEnrichOnCreate: enabled, sourceCaptureConsent: "allow" as const };
    const complete = vi.fn(async (_selection: unknown, request: Record<string, unknown>) => ({
      text: typeof request.user === "string" && request.user.includes("0:30 Wind drives waves.")
        ? JSON.stringify({
            summary: "How wind drives waves.",
            chapters: [{ start: "0:00", title: "Wind" }],
            key_moments: [{ time: "0:30", moment: "Wind drives waves." }],
          })
        : "{}",
    }));
    const controller = controllerHarness(complete, {
      settings: () => settings,
      enrichApp: app,
      vault: { cachedRead: () => app.vault.cachedRead(file) },
      router: () => ({ utilitySelection: async () => selection(), completeResolved: complete }),
      fetchTranscript: async () => ({
        segments: [{ start: 0, text: "Welcome to the talk." }, { start: 30, text: "Wind drives waves." }],
        chapters: [],
      }),
    });
    try {
      controller.queueEnrich(file);
      await vi.advanceTimersByTimeAsync(1600);
      const saved = await app.vault.cachedRead(file);
      if (enabled) {
        expect(saved).toContain("transcript_summary: How wind drives waves.");
        expect(saved).toContain("0:30 — Wind drives waves.");
      } else {
        expect(saved).toBe(content);
      }
    } finally {
      controller.destroy();
    }
  });

  it("routes extraction through JSON mode with thinking disabled and a larger budget", async () => {
    // Regression: enrichment sent free-form 1024-token completions, so a
    // thinking utility model exhausted the budget on hidden reasoning and
    // replied empty — ExtractError "reply was not valid JSON".
    const complete = vi.fn(async () => ({ text: "{}", provider: selection().provider }));
    const selected = selection();
    const deps = controllerHarness(complete).buildEnrichDeps(selected);
    await deps.complete("sys", "user", { maxTokens: 4096, responseSchema: { type: "object" }, disableThinking: true });
    expect(complete).toHaveBeenCalledWith(selected, expect.objectContaining({
      maxTokens: 4096,
      responseFormat: "json",
      responseSchema: { type: "object" },
      thinking: { type: "disabled" },
    }));
  });

  it("leaves the default completion shape untouched when no opts are given", async () => {
    const complete = vi.fn(async () => ({ text: "ok", provider: selection().provider }));
    const selected = selection();
    const deps = controllerHarness(complete).buildEnrichDeps(selected);
    await deps.complete("sys", "user");
    expect(complete).toHaveBeenCalledWith(selected, { system: "sys", user: "user" });
  });

  it("uses one approved Claude selection for both completion and enrichedBy without changing settings", async () => {
    Platform.isMobile = true;
    Platform.isDesktop = false;
    const { plugin, router } = mobilePlugin({ model: CHOSEN_MODEL });
    const complete = vi.spyOn(router, "completeResolved").mockResolvedValue({ text: "{}", provider: router.anthropic });
    const opened = vi.spyOn(ChoiceModal.prototype, "open");

    const pending = resolvedEnrichDeps(plugin);
    await Promise.resolve();
    choose("Use Claude this session");
    const deps = await pending;
    await deps.complete("sys", "private note");

    expect(deps.enrichedBy).toBe("claude");
    expect(complete).toHaveBeenCalledWith(
      expect.objectContaining({ provider: router.anthropic, model: CHOSEN_MODEL }),
      { system: "sys", user: "private note" },
    );
    expect(plugin.settings.utilityBackend).toBe("ollama");

    await resolvedEnrichDeps(plugin);
    expect(opened).toHaveBeenCalledTimes(1);
  });

  it("keeps all source-ingestion progress in the in-app activity surface", async () => {
    Platform.isMobile = true;
    Platform.isDesktop = false;
    const { app, file, plugin, router } = mobilePlugin({
      utilityBackend: "custom",
      openaiCompatHost: "https://models.example.com/v1",
      openaiCompatModel: "remote-model",
    });
    vi.spyOn(router.openaiCompat, "complete").mockResolvedValue(JSON.stringify({
      title: "Private note",
      site: "Vault",
      summary: "Private content.",
    }));

    await plugin.views().enrichInboxItem(file, { inline: true });
    expect(getNotices()).toEqual([]);

    const manual = app.vault.seed("Clippings/manual.md", "Manual clip");
    await plugin.views().enrichInboxItem(manual);
    expect(getNotices()).toEqual([]);
    expect(plugin.activity.snapshot().records[0]).toMatchObject({
      id: "source-enrichment:Clippings/manual.md",
      state: "succeeded",
      completed: 1,
      total: 1,
      percent: 100,
      succeeded: 1,
    });
  });

  it("rejects a mobile source above 5 MiB before reading the note or calling the model", async () => {
    Platform.isMobile = true;
    Platform.isDesktop = false;
    const { app, file, plugin, router } = mobilePlugin({
      utilityBackend: "custom",
      openaiCompatHost: "https://models.example.com/v1",
      openaiCompatModel: "remote-model",
    });
    file.stat.size = (5 * 1024 * 1024) + 1;
    const read = vi.spyOn(app.vault, "cachedRead");
    const complete = vi.spyOn(router.openaiCompat, "complete");

    const outcome = await plugin.views().enrichInboxItem(file, { inline: true, refreshInboxViews: false });

    expect(outcome.status).toBe("failed");
    if (outcome.status === "failed") expect(outcome.error.message).toMatch(/5 MiB.*reduce|reduce.*5 MiB/i);
    expect(read).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
  });

  it("reads an admitted source only once before its atomic frontmatter write", async () => {
    Platform.isMobile = true;
    Platform.isDesktop = false;
    const { app, file, plugin, router } = mobilePlugin({
      utilityBackend: "custom",
      openaiCompatHost: "https://models.example.com/v1",
      openaiCompatModel: "remote-model",
    });
    vi.spyOn(router.openaiCompat, "complete").mockResolvedValue(JSON.stringify({
      title: "Private note",
      site: "Vault",
      summary: "Private content.",
    }));
    const read = vi.spyOn(app.vault, "cachedRead");

    await expect(plugin.views().enrichInboxItem(file, { inline: true, refreshInboxViews: false }))
      .resolves.toEqual({ status: "enriched" });

    expect(read).toHaveBeenCalledTimes(1);
  });

  it("resolves model topics into tags against the vault vocabulary and writes topics raw", async () => {
    const { app, file, plugin, router } = mobilePlugin({
      utilityBackend: "custom",
      openaiCompatHost: "https://models.example.com/v1",
      openaiCompatModel: "remote-model",
      sourceBaseTags: ["source"],
    });
    app.vault.seed("Notes/Existing.md", "x", { tags: ["llm"] });
    app.vault.seed("Notes/S1.md", "x", { tags: ["sources"] });
    app.vault.seed("Notes/S2.md", "x", { tags: ["sources"] });
    const complete = vi.spyOn(router.openaiCompat, "complete").mockResolvedValue(JSON.stringify({
      title: "Private note",
      site: "Vault",
      summary: "Private content.",
      topics: ["LLMs", "brand-new"],
    }));

    await expect(plugin.views().enrichInboxItem(file, { inline: true, refreshInboxViews: false }))
      .resolves.toEqual({ status: "enriched" });

    const written = await app.vault.read(file);
    expect(written).toContain("topics:\n  - LLMs\n  - brand-new\n");
    expect(written).toContain("tags:\n  - source\n  - llm\n  - brand-new\n");
    expect(written).not.toContain("sources");
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it("resolves research-source topics into tags and keeps topics raw", async () => {
    const { app, plugin, router } = mobilePlugin({
      utilityBackend: "custom",
      openaiCompatHost: "https://models.example.com/v1",
      openaiCompatModel: "remote-model",
      sourceBaseTags: ["source"],
    });
    app.vault.seed("Notes/Existing.md", "x", { tags: ["llm"] });
    app.vault.seed("Notes/S1.md", "x", { tags: ["sources"] });
    app.vault.seed("Notes/S2.md", "x", { tags: ["sources"] });
    const body = "x".repeat(400);
    const note = app.vault.seed(
      "Research/Source.md",
      `---\ntitle: Test\ntype: research-source\n---\n\n## Captured content\n\n<!-- cavi:capture version=1 chars=${body.length} -->\n${body}\n<!-- cavi:capture:end -->\n`,
    );
    const complete = vi.spyOn(router.openaiCompat, "complete").mockResolvedValue(JSON.stringify({
      summary: "A summary.",
      key_claims: ["c"],
      topics: ["LLMs", "brand-new"],
    }));

    await expect(enrichmentController(plugin).enrichResearchSource(note)).resolves.toEqual({ status: "enriched" });

    const written = await app.vault.read(note);
    expect(written).toContain("topics:\n  - LLMs\n  - brand-new\n");
    expect(written).toContain("tags:\n  - source\n  - llm\n  - brand-new\n");
    expect(written).not.toContain("sources");
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it("does not run the tag resolver for an enrichment without topics", async () => {
    const app = new App();
    const body = "x".repeat(400);
    const note = app.vault.seed(
      "Research/NoTopics.md",
      `---\ntitle: Test\ntype: research-source\n---\n\n## Captured content\n\n<!-- cavi:capture version=1 chars=${body.length} -->\n${body}\n<!-- cavi:capture:end -->\n`,
    );
    const resolveTags = vi.fn((tags: string[]) => tags);
    const completeResolved = vi.fn(async () => ({ text: JSON.stringify({ summary: "A summary.", key_claims: ["c"] }) }));
    const controller = controllerHarness(completeResolved, {
      resolveTags,
      router: () => ({ utilitySelection: async () => selection(), completeResolved }) as never,
      enrichApp: app as never,
      vault: { cachedRead: async () => app.vault.cachedRead(note) },
      settings: () => ({ ...DEFAULT_SETTINGS, sourceCaptureConsent: "allow" }),
    });
    await controller.enrichResearchSource(note as never);
    expect(completeResolved).toHaveBeenCalledTimes(1);
    expect(resolveTags).not.toHaveBeenCalled();
  });

  it("/frontmatter resolves suggested tags against the vault and marks new ones in the review modal", async () => {
    const { app, plugin, router } = mobilePlugin({ utilityBackend: "custom", openaiCompatHost: "https://models.example.com/v1", openaiCompatModel: "remote-model" });
    app.vault.seed("Notes/Existing.md", "x", { tags: ["llm"] });
    const active = app.vault.seed("Notes/Active.md", "Some content about models.");
    app.workspace = { getActiveFile: () => active, getLeavesOfType: () => [] } as never;
    vi.spyOn(router.openaiCompat, "complete").mockResolvedValue("TYPE: -\nTAGS: LLMs, brand-new\nSUMMARY: s");

    const pending = plugin.noteFlows().suggestFrontmatterForActiveNote();
    const collect = (e: FakeElement): string => [e.textContent, ...e.children.map(collect)].join("\n");
    await vi.waitFor(() => expect(collect(getLastOpenedModal()!.contentEl as unknown as FakeElement)).toContain("llm, brand-new (new)"));
    getLastOpenedModal()!.close();
    await pending;
  });

  it("Tidy proposes resolved tags and lists only the new ones as new", async () => {
    const { app, plugin, router } = mobilePlugin({ utilityBackend: "custom", openaiCompatHost: "https://models.example.com/v1", openaiCompatModel: "remote-model" });
    app.vault.seed("Notes/Existing.md", "x", { tags: ["llm"] });
    const note = app.vault.seed("Notes/Active.md", "Some content about models.");
    vi.spyOn(router.openaiCompat, "complete").mockResolvedValue("TITLE: T\nTAGS: LLMs, brand-new\nSUMMARY: s");

    const { proposal } = (await (plugin.noteFlows() as unknown as PrivateNoteFlows).buildEnrichProposal(note, await app.vault.cachedRead(note), { rename: false, frontmatter: true, links: false, lint: false, autoApply: false })) as {
      proposal: { frontmatter: { tags: string[]; addedTags: string[]; newTags: string[] } };
    };

    expect(proposal.frontmatter.addedTags).toEqual(["llm", "brand-new"]);
    expect(proposal.frontmatter.newTags).toEqual(["brand-new"]);
  });

  it("reads a CSV once and preserves derived columns and rows through the public enrichment path", async () => {
    Platform.isMobile = true;
    Platform.isDesktop = false;
    const { app, plugin, router } = mobilePlugin({
      utilityBackend: "custom",
      openaiCompatHost: "https://models.example.com/v1",
      openaiCompatModel: "remote-model",
    });
    const csv = app.vault.seed("Clippings/sales.csv", "date,units\n2024,10\n2025,20");
    vi.spyOn(router.openaiCompat, "complete").mockResolvedValue(JSON.stringify({
      title: "Sales",
      summary: "Monthly sales.",
    }));
    const read = vi.spyOn(app.vault, "cachedRead");

    await expect(plugin.views().enrichInboxItem(csv, { inline: true, refreshInboxViews: false }))
      .resolves.toEqual({ status: "enriched" });

    expect(read).toHaveBeenCalledTimes(1);
    const sidecar = app.vault.getAbstractFileByPath("Clippings/sales.md");
    expect(sidecar).toBeInstanceOf(TFile);
    const written = await app.vault.cachedRead(sidecar as TFile);
    expect(written).toContain("columns:");
    expect(written).toContain('  - "date"');
    expect(written).toContain('  - "units"');
    expect(written).toContain("rows: 2");
  });

  it("keeps chat instructions and vault context out of source extraction requests", async () => {
    Platform.isMobile = true;
    Platform.isDesktop = false;
    const { app, file, plugin, router } = mobilePlugin({
      utilityBackend: "custom",
      openaiCompatHost: "https://models.example.com/v1",
      openaiCompatModel: "remote-model",
      systemPrompt: "CHAT-SYSTEM-SENTINEL",
      context: { activeNote: true, selection: true, linkedNotes: true, searchVault: true },
    });
    app.vault.seed("Private/active-context.md", "VAULT-CONTEXT-SENTINEL");
    const complete = vi.spyOn(router.openaiCompat, "complete").mockResolvedValue(JSON.stringify({
      title: "Private note",
      site: "Vault",
      summary: "Private content.",
    }));

    await expect(plugin.views().enrichInboxItem(file, { inline: true, refreshInboxViews: false }))
      .resolves.toEqual({ status: "enriched" });

    expect(complete).toHaveBeenCalledTimes(1);
    const request = complete.mock.calls[0]?.[0];
    expect(request?.system).toContain("You extract structured metadata");
    expect(request?.system).not.toContain("CHAT-SYSTEM-SENTINEL");
    expect(request?.messages).toHaveLength(1);
    expect(request?.messages[0]?.content).toContain("Private note content.");
    expect(request?.messages[0]?.content).not.toContain("VAULT-CONTEXT-SENTINEL");
  });

  it("keeps a successful public Inbox enrichment successful when one registered Inbox view cannot refresh", async () => {
    Platform.isMobile = true;
    Platform.isDesktop = false;
    const { app, file, plugin, router } = mobilePlugin({
      utilityBackend: "custom",
      openaiCompatHost: "https://models.example.com/v1",
      openaiCompatModel: "remote-model",
    });
    vi.spyOn(router.openaiCompat, "complete").mockResolvedValue(JSON.stringify({
      title: "Private note",
      site: "Vault",
      summary: "Private content.",
    }));
    const broken = new InboxView(new WorkspaceLeaf(app), plugin);
    const healthy = new InboxView(new WorkspaceLeaf(app), plugin);
    const refreshFailure = new Error("closed Inbox leaf");
    vi.spyOn(broken, "render").mockRejectedValue(refreshFailure);
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    app.workspace = {
      getLeaf: () => ({ openFile: async () => undefined }),
      getLeavesOfType: (type: string) => type === INBOX_VIEW_TYPE
        ? [{ view: broken }, { view: healthy }]
        : [],
    } as never;

    await expect(plugin.views().enrichInboxItem(file, { inline: true })).resolves.toEqual({ status: "enriched" });

    expect(await app.vault.cachedRead(file)).toMatch(/source_enriched:\s*true/);
    expect((healthy.contentEl as unknown as FakeElement).querySelector(".cc-inbox-operation-status")?.textContent).toContain("Ready to enrich");
    expect(warning).toHaveBeenCalledWith("[companion] Inbox refresh failed", refreshFailure);
  });

  it("denial is session-cached and prevents a model call or note write", async () => {
    Platform.isMobile = true;
    Platform.isDesktop = false;
    const { app, file, plugin, router } = mobilePlugin();
    const before = await app.vault.cachedRead(file);
    const complete = vi.spyOn(router, "completeResolved");
    const opened = vi.spyOn(ChoiceModal.prototype, "open");

    const pending = plugin.views().enrichInboxItem(file);
    await settle();
    choose("Don't send");
    await pending;

    expect(complete).not.toHaveBeenCalled();
    expect(await app.vault.cachedRead(file)).toBe(before);
    expect(getNotices()).toEqual([]);
    expect(latestEnrichmentActivityMessage(plugin)).toMatch(/not approved.*LAN or remote endpoint/i);
    expect(latestEnrichmentActivityMessage(plugin)).not.toMatch(/see console/i);
    await expect(resolvedEnrichDeps(plugin)).rejects.toThrow(/not approved.*LAN or remote endpoint/i);
    expect(opened).toHaveBeenCalledTimes(1);
    expect(plugin.settings.utilityBackend).toBe("ollama");
  });

  it("missing Claude credentials blocks mobile loopback enrichment without prompting", async () => {
    Platform.isMobile = true;
    Platform.isDesktop = false;
    const { plugin, router } = mobilePlugin({ apiKey: "", oauthToken: "" });
    const complete = vi.spyOn(router, "completeResolved");
    const opened = vi.spyOn(ChoiceModal.prototype, "open");

    await expect(resolvedEnrichDeps(plugin)).rejects.toThrow(/Anthropic credential.*LAN or remote endpoint/i);

    expect(opened).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
  });

  it("shows the actual mobile LAN utility backend in Inbox", async () => {
    Platform.isMobile = true;
    Platform.isDesktop = false;
    const { app, plugin } = mobilePlugin({
      utilityBackend: "custom",
      openaiCompatHost: "http://192.168.1.24:1234",
      openaiCompatModel: "mlx-3b",
    });
    const view = new InboxView(new WorkspaceLeaf(app), plugin);

    await view.render();

    expect((view.contentEl as unknown as FakeElement).querySelector(".cc-inbox-backend")?.textContent).toBe(
      "Utility: OpenAI-compatible endpoint · mlx-3b",
    );
  });

  it("attributes enrichment failures to the runtime-selected custom endpoint", () => {
    Platform.isMobile = true;
    Platform.isDesktop = false;
    const { plugin } = mobilePlugin({
      utilityBackend: "custom",
      openaiCompatHost: "https://models.example.com",
      openaiCompatModel: "remote-model",
    });

    expect(plugin.utilityRouting().enrichmentErrorHint("failed to fetch")).toContain(
      "OpenAI-compatible endpoint at https://models.example.com",
    );
  });

  it("gates auto-tag utility completion through the same mobile consent boundary", async () => {
    Platform.isMobile = true;
    Platform.isDesktop = false;
    const { router } = mobilePlugin();
    const ollamaComplete = vi.spyOn(router.ollama, "complete").mockResolvedValue("unsafe");
    const claudeComplete = vi.spyOn(router.anthropic, "complete").mockResolvedValue("unsafe");
    const opened = vi.spyOn(ChoiceModal.prototype, "open");

    const pending = summarizeAndTag(router, "Private note content.", new Map());
    await settle();

    expect(opened).toHaveBeenCalledTimes(1);
    choose("Don't send");
    await expect(pending).rejects.toThrow(/not approved.*LAN or remote endpoint/i);
    expect(ollamaComplete).not.toHaveBeenCalled();
    expect(claudeComplete).not.toHaveBeenCalled();
  });

  it("serializes concurrent mobile fallback consent and keeps denial authoritative", async () => {
    Platform.isMobile = true;
    Platform.isDesktop = false;
    const { plugin, router } = mobilePlugin();
    const ollamaComplete = vi.spyOn(router.ollama, "complete").mockResolvedValue("unsafe");
    const claudeComplete = vi.spyOn(router.anthropic, "complete").mockResolvedValue("unsafe");
    const opened = vi.spyOn(ChoiceModal.prototype, "open");

    const first = resolvedEnrichDeps(plugin);
    const second = resolvedEnrichDeps(plugin);
    const settled = Promise.allSettled([first, second]);
    await settle();

    expect(opened).toHaveBeenCalledTimes(1);
    const buttons = (getLastOpenedModal()?.contentEl as unknown as FakeElement).querySelectorAll("button");
    const deny = buttons.find((button) => button.textContent === "Don't send");
    const allow = buttons.find((button) => button.textContent === "Use Claude this session");
    deny?.dispatchEvent({ type: "click" });
    allow?.dispatchEvent({ type: "click" });

    expect((await settled).map((result) => result.status)).toEqual(["rejected", "rejected"]);
    await expect(resolvedEnrichDeps(plugin)).rejects.toThrow(/not approved/i);
    expect(opened).toHaveBeenCalledTimes(1);
    expect(ollamaComplete).not.toHaveBeenCalled();
    expect(claudeComplete).not.toHaveBeenCalled();
  });

  it("shows actionable in-app activity and performs no I/O for configured Claude without credentials", async () => {
    Platform.isMobile = true;
    Platform.isDesktop = false;
    const { app, file, plugin, router } = mobilePlugin({ utilityBackend: "claude", apiKey: "", oauthToken: "" });
    const before = await app.vault.cachedRead(file);
    const complete = vi.spyOn(router.anthropic, "complete").mockResolvedValue("unsafe");

    await plugin.views().enrichInboxItem(file);

    expect(complete).not.toHaveBeenCalled();
    expect(await app.vault.cachedRead(file)).toBe(before);
    expect(getNotices()).toEqual([]);
    expect(latestEnrichmentActivityMessage(plugin)).toMatch(/no Anthropic credential.*add a credential/i);
    expect(latestEnrichmentActivityMessage(plugin)).not.toMatch(/see console/i);
  });

  it("attributes a provider failure to the pinned endpoint even if settings change in flight", async () => {
    Platform.isMobile = true;
    Platform.isDesktop = false;
    const original = "https://models.example.com/v1";
    const { plugin, router } = mobilePlugin({
      utilityBackend: "custom",
      openaiCompatHost: original,
      openaiCompatModel: "remote-model",
    });
    let fail!: (reason: Error) => void;
    const response = new Promise<string>((_resolve, reject) => { fail = reject; });
    vi.spyOn(router.openaiCompat, "complete").mockReturnValue(response);

    const pending = plugin.views().enrichInboxItem((plugin.app.vault.getAbstractFileByPath("Clippings/private.md") as TFile));
    await settle();
    plugin.settings.openaiCompatHost = "https://changed.example.com/v1";
    fail(new Error("failed to fetch"));
    await pending;

    expect(getNotices()).toEqual([]);
    expect(latestEnrichmentActivityMessage(plugin)).toContain(`OpenAI-compatible endpoint at ${original}`);
    expect(latestEnrichmentActivityMessage(plugin)).not.toContain("changed.example.com");
  });

  it("redacts invalid endpoint credentials from the actionable activity", async () => {
    Platform.isMobile = true;
    Platform.isDesktop = false;
    const { file, plugin, router } = mobilePlugin({
      utilityBackend: "custom",
      openaiCompatHost: "http://alice:supersecret@models.example.com/v1",
      openaiCompatModel: "remote-model",
    });
    const complete = vi.spyOn(router.openaiCompat, "complete").mockResolvedValue("unsafe");

    await plugin.views().enrichInboxItem(file);

    expect(complete).not.toHaveBeenCalled();
    expect(getNotices()).toEqual([]);
    expect(latestEnrichmentActivityMessage(plugin)).toContain("http://models.example.com/v1");
    expect(latestEnrichmentActivityMessage(plugin)).toMatch(/invalid/i);
    expect(latestEnrichmentActivityMessage(plugin)).not.toMatch(/alice|supersecret/i);
  });

  it("aborts clipping organization when enrichment fallback is denied instead of proposing default moves", async () => {
    Platform.isMobile = true;
    Platform.isDesktop = false;
    const { app, file, plugin, router } = mobilePlugin();
    const before = await app.vault.cachedRead(file);
    const review = vi.spyOn(OrganizeReviewModal.prototype, "open");
    const ollamaComplete = vi.spyOn(router.ollama, "complete").mockResolvedValue("unsafe");
    const claudeComplete = vi.spyOn(router.anthropic, "complete").mockResolvedValue("unsafe");

    const pending = plugin.organizeClippings();
    await settle();
    choose("Don't send");
    await pending;

    expect(review).not.toHaveBeenCalled();
    expect(ollamaComplete).not.toHaveBeenCalled();
    expect(claudeComplete).not.toHaveBeenCalled();
    expect(await app.vault.cachedRead(file)).toBe(before);
    expect(getNoticeMessages().at(-1)).toMatch(/organizing stopped.*not approved/i);
  });

  it("stops mobile organization after extraction exhausts repairs on the first clip", async () => {
    Platform.isMobile = true;
    Platform.isDesktop = false;
    const { app, file, plugin, router } = mobilePlugin({ ollamaHost: "http://192.0.2.5:11434" });
    const second = app.vault.seed("Clippings/second.md", "Another clip.");
    const complete = vi.spyOn(router.ollama, "complete").mockResolvedValue("not JSON");

    await plugin.organizeClippings();

    expect(complete).toHaveBeenCalledTimes(3);
    expect(file.path).toBe("Clippings/private.md");
    expect(second.path).toBe("Clippings/second.md");
    expect(getNoticeMessages().at(-1)).toMatch(/^Organizing stopped — extraction failed/);
  });

  it("protects research records and personal or edited triage notes across reruns", async () => {
    const { app, file, plugin, router } = mobilePlugin();
    await app.vault.modify(file, "---\nsource_enriched: true\n---\nA clipping.");
    const personal = app.vault.seed("Clippings/Triage.md", "Personal notes");
    const record = "---\ntype: research-question\n---\nSensitive question";
    const question = app.vault.seed("Clippings/Questions/Survey.md", record);
    const utility = vi.spyOn(router.ollama, "complete");
    const chat = vi.spyOn(router.anthropic, "complete").mockResolvedValue(
      JSON.stringify({ groups: [{ theme: "Tides", paths: [file.path, question.path] }] }),
    );
    const run = () => (plugin as unknown as PrivateEnrich).triageClippings();
    expect((await plugin.enrichment().runEnrich(question, false)).status).toBe("skipped");
    await run();
    expect(await app.vault.read(personal)).toBe("Personal notes");
    const output = app.vault.getMarkdownFiles().find(f => f.path === "Clippings/Triage 2.md")!;
    expect(await app.vault.read(output)).toContain("Tides");
    await run();
    expect(app.vault.getAbstractFileByPath("Clippings/Triage 3.md")).toBeNull();
    await app.vault.modify(output, (await app.vault.read(output)) + "Keep me.");
    await run();
    expect(await app.vault.read(output)).toContain("Keep me.");
    expect(app.vault.getAbstractFileByPath("Clippings/Triage 3.md")).not.toBeNull();
    expect(await app.vault.read(question)).toBe(record);
    expect(utility).not.toHaveBeenCalled();
    expect(JSON.stringify(chat.mock.calls)).not.toContain("Sensitive question");
  });

  it("aborts triage on denied enrichment before excerpts reach the chat provider or a board is written", async () => {
    Platform.isMobile = true;
    Platform.isDesktop = false;
    const { app, plugin, router } = mobilePlugin();
    const claudeComplete = vi.spyOn(router.anthropic, "complete").mockResolvedValue(
      JSON.stringify({ groups: [{ theme: "Private", paths: ["Clippings/private.md"], rationale: "private" }] }),
    );

    const pending = (plugin as unknown as PrivateEnrich).triageClippings();
    await settle();
    choose("Don't send");
    await pending;

    expect(claudeComplete).not.toHaveBeenCalled();
    expect(app.vault.getAbstractFileByPath("Clippings/Triage.md")).toBeNull();
    expect(getNoticeMessages().at(-1)).toMatch(/^Finding themes stopped — .*not approved/i);
  });

  it("a denial stops theme finding even when other clips are already enriched", async () => {
    Platform.isMobile = true;
    Platform.isDesktop = false;
    const { app, plugin, router } = mobilePlugin();
    app.vault.seed("Clippings/done.md", "---\nsource_enriched: true\ntitle: Done\n---\nDone body.");
    const claudeComplete = vi.spyOn(router.anthropic, "complete").mockResolvedValue(
      JSON.stringify({ groups: [{ theme: "Done", paths: ["Clippings/done.md"] }] }),
    );

    const pending = (plugin as unknown as PrivateEnrich).triageClippings();
    await settle();
    choose("Don't send");
    await pending;

    expect(claudeComplete).not.toHaveBeenCalled();
    expect(app.vault.getAbstractFileByPath("Clippings/Triage.md")).toBeNull();
    expect(getNoticeMessages().at(-1)).toMatch(/^Finding themes stopped — .*not approved/i);
  });

  it("propagates denied utility tagging so note enrichment cannot continue into chat lint or review", async () => {
    Platform.isMobile = true;
    Platform.isDesktop = false;
    const { app, file, plugin, router } = mobilePlugin();
    const before = await app.vault.cachedRead(file);
    const claudeComplete = vi.spyOn(router.anthropic, "complete").mockResolvedValue("unsafe");

    const pending = (plugin.noteFlows() as unknown as PrivateNoteFlows).buildEnrichProposal(file, before, {
      rename: true,
      frontmatter: true,
      links: true,
      lint: true,
      autoApply: false,
    });
    await settle();
    choose("Don't send");

    await expect(pending).rejects.toThrow(/not approved/i);
    expect(claudeComplete).not.toHaveBeenCalled();
    expect(await app.vault.cachedRead(file)).toBe(before);
  });

  it("aborts folder organization on denied utility inference instead of proposing misc moves", async () => {
    Platform.isMobile = true;
    Platform.isDesktop = false;
    const { file, plugin, router } = mobilePlugin();
    const folder = Object.assign(new TFolder("Clippings"), { children: [file], name: "Clippings" });
    const review = vi.spyOn(OrganizeReviewModal.prototype, "open");
    const claudeComplete = vi.spyOn(router.anthropic, "complete").mockResolvedValue("unsafe");

    const pending = plugin.clippings().organizeFolder(folder);
    await settle();
    choose("Don't send");
    await pending;

    expect(review).not.toHaveBeenCalled();
    expect(claudeComplete).not.toHaveBeenCalled();
    expect(getNoticeMessages().at(-1)).toMatch(/organize failed.*not approved/i);
  });

  it("discloses every session-global utility content category and the default Anthropic destination", async () => {
    Platform.isMobile = true;
    Platform.isDesktop = false;
    const { plugin } = mobilePlugin();

    const pending = resolvedEnrichDeps(plugin);
    const rejected = expect(pending).rejects.toThrow(/not approved/i);
    await settle();
    const copy = (getLastOpenedModal()?.contentEl as unknown as FakeElement)
      .querySelector("p")?.textContent ?? "";

    choose("Don't send");
    await rejected;
    expect(copy).toMatch(/source enrichment/i);
    expect(copy).toMatch(/tagging.*organization/i);
    expect(copy).toMatch(/summaries.*frontmatter/i);
    expect(copy).toMatch(/memory consolidation.*session content/i);
    expect(copy).toMatch(/plugin session/i);
    expect(copy).toMatch(/Anthropic API at https:\/\/api\.anthropic\.com/i);
  });

  it("identifies the sanitized environment destination as an Anthropic-compatible gateway", async () => {
    Platform.isMobile = true;
    Platform.isDesktop = false;
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-api-gateway-copy");
    vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "");
    vi.stubEnv("ANTHROPIC_BASE_URL", "https://gateway.example.com/anthropic/");
    const { plugin } = mobilePlugin({ authMode: "environment", apiKey: "", baseUrl: "" });

    const pending = resolvedEnrichDeps(plugin);
    const rejected = expect(pending).rejects.toThrow(/not approved/i);
    await settle();
    const copy = (getLastOpenedModal()?.contentEl as unknown as FakeElement)
      .querySelector("p")?.textContent ?? "";

    choose("Don't send");
    await rejected;
    expect(copy).toContain("Anthropic-compatible gateway at https://gateway.example.com/anthropic");
    expect(copy).not.toMatch(/Claude \(Anthropic API\)/i);
    expect(copy).not.toMatch(/sk-ant-api-gateway-copy|@/i);
  });

  it("rechecks current credentials after deferred consent and cannot use a stale credentialed router", async () => {
    Platform.isMobile = true;
    Platform.isDesktop = false;
    const { app, file, plugin, router: staleRouter } = mobilePlugin();
    const before = await app.vault.cachedRead(file);
    const staleComplete = vi.spyOn(staleRouter.anthropic, "complete").mockResolvedValue(JSON.stringify({
      title: "Private note",
      site: "Vault",
      summary: "Private content.",
    }));

    const pending = plugin.views().enrichInboxItem(file);
    await settle();
    plugin.settings.apiKey = "";
    plugin.settings.oauthToken = "";
    await saveHarnessSettings(plugin);
    const currentRouter = plugin.router();
    const currentComplete = vi.spyOn(currentRouter.anthropic, "complete").mockResolvedValue("unsafe");
    choose("Use Claude this session");
    await pending;

    expect(staleComplete).not.toHaveBeenCalled();
    expect(currentComplete).not.toHaveBeenCalled();
    expect(await app.vault.cachedRead(file)).toBe(before);
    expect(latestEnrichmentActivityMessage(plugin)).toMatch(/no Anthropic credential.*add a credential/i);
  });

  it("aborts deferred consent when the configured backend changes instead of calling either router", async () => {
    Platform.isMobile = true;
    Platform.isDesktop = false;
    const { app, file, plugin, router: staleRouter } = mobilePlugin();
    const before = await app.vault.cachedRead(file);
    const opened = vi.spyOn(ChoiceModal.prototype, "open");
    const staleComplete = vi.spyOn(staleRouter.anthropic, "complete").mockResolvedValue(JSON.stringify({
      title: "Private note",
      site: "Vault",
      summary: "Private content.",
    }));

    const pending = plugin.views().enrichInboxItem(file);
    await settle();
    plugin.settings.utilityBackend = "custom";
    plugin.settings.openaiCompatHost = "https://current.example.com/v1";
    plugin.settings.openaiCompatModel = "current-model";
    await saveHarnessSettings(plugin);
    const currentRouter = plugin.router();
    const currentComplete = vi.spyOn(currentRouter.openaiCompat, "complete").mockResolvedValue("unsafe");
    choose("Use Claude this session");
    await pending;

    expect(staleComplete).not.toHaveBeenCalled();
    expect(currentComplete).not.toHaveBeenCalled();
    expect(await app.vault.cachedRead(file)).toBe(before);
    expect(latestEnrichmentActivityMessage(plugin)).toMatch(/settings changed.*current.*custom.*retry/i);

    plugin.settings.utilityBackend = "ollama";
    plugin.settings.ollamaHost = "http://localhost:11434";
    await saveHarnessSettings(plugin);
    const retry = resolvedEnrichDeps(plugin);
    await settle();
    expect(opened).toHaveBeenCalledTimes(2);
    choose("Don't send");
    await expect(retry).rejects.toThrow(/not approved/i);
  });

  it("does not apply an Allow when the resolved fallback gateway changes while the modal is open", async () => {
    Platform.isMobile = true;
    Platform.isDesktop = false;
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-api-gateway-a");
    vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "");
    vi.stubEnv("ANTHROPIC_BASE_URL", "https://gateway-a.example.com/v1");
    const { app, file, plugin } = mobilePlugin({ authMode: "environment", apiKey: "", baseUrl: "" });
    const before = await app.vault.cachedRead(file);
    const complete = vi.spyOn(AnthropicProvider.prototype, "complete").mockResolvedValue(JSON.stringify({
      title: "Private note",
      site: "Vault",
      summary: "Private content.",
    }));

    const pending = plugin.views().enrichInboxItem(file);
    await settle();
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-api-gateway-b");
    vi.stubEnv("ANTHROPIC_BASE_URL", "https://gateway-b.example.com/v1");
    choose("Use Claude this session");
    await pending;

    expect(complete).not.toHaveBeenCalled();
    expect(await app.vault.cachedRead(file)).toBe(before);
    expect(latestEnrichmentActivityMessage(plugin)).toMatch(/gateway-b\.example\.com\/v1.*changed.*retry|changed.*gateway-b\.example\.com\/v1.*retry/i);
  });

  it("invalidates cached Allow and asks again after the fallback gateway and credential change", async () => {
    Platform.isMobile = true;
    Platform.isDesktop = false;
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-api-gateway-a");
    vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "");
    vi.stubEnv("ANTHROPIC_BASE_URL", "https://gateway-a.example.com/v1");
    const { app, file, plugin } = mobilePlugin({ authMode: "environment", apiKey: "", baseUrl: "" });
    const before = await app.vault.cachedRead(file);
    const opened = vi.spyOn(ChoiceModal.prototype, "open");

    const first = resolvedEnrichDeps(plugin);
    await settle();
    choose("Use Claude this session");
    await first;

    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-api-gateway-b");
    vi.stubEnv("ANTHROPIC_BASE_URL", "https://gateway-b.example.com/v1");
    const complete = vi.spyOn(AnthropicProvider.prototype, "complete").mockResolvedValue("unsafe");

    const pending = plugin.views().enrichInboxItem(file);
    await settle();
    expect(opened).toHaveBeenCalledTimes(2);
    expect(complete).not.toHaveBeenCalled();
    expect(await app.vault.cachedRead(file)).toBe(before);
    const copy = (getLastOpenedModal()?.contentEl as unknown as FakeElement)
      .querySelector("p")?.textContent ?? "";
    expect(copy).toContain("https://gateway-b.example.com/v1");
    choose("Don't send");
    await pending;

    expect(complete).not.toHaveBeenCalled();
    expect(await app.vault.cachedRead(file)).toBe(before);
  });

  it("invalidates cached Allow after an API-key-only settings rotation", async () => {
    Platform.isMobile = true;
    Platform.isDesktop = false;
    const { app, file, plugin } = mobilePlugin({ apiKey: "sk-ant-api-settings-a" });
    const before = await app.vault.cachedRead(file);
    const opened = vi.spyOn(ChoiceModal.prototype, "open");

    const first = resolvedEnrichDeps(plugin);
    await settle();
    choose("Use Claude this session");
    await first;

    plugin.settings.apiKey = "sk-ant-api-settings-b";
    await saveHarnessSettings(plugin);
    const complete = vi.spyOn(AnthropicProvider.prototype, "complete").mockResolvedValue(JSON.stringify({
      title: "Private note",
      site: "Vault",
      summary: "Private content.",
    }));
    const pending = plugin.views().enrichInboxItem(file);
    await settle();

    expect(opened).toHaveBeenCalledTimes(2);
    expect(complete).not.toHaveBeenCalled();
    expect(await app.vault.cachedRead(file)).toBe(before);
    choose("Don't send");
    await pending;
    expect(complete).not.toHaveBeenCalled();
    expect(await app.vault.cachedRead(file)).toBe(before);
  });

  it("does not apply an open consent modal after an OAuth-token-only settings rotation", async () => {
    Platform.isMobile = true;
    Platform.isDesktop = false;
    const { app, file, plugin } = mobilePlugin({
      authMode: "oauthToken",
      apiKey: "",
      oauthToken: "sk-ant-oat-settings-a",
    });
    const before = await app.vault.cachedRead(file);
    const complete = vi.spyOn(AnthropicProvider.prototype, "complete").mockResolvedValue(JSON.stringify({
      title: "Private note",
      site: "Vault",
      summary: "Private content.",
    }));

    const pending = plugin.views().enrichInboxItem(file);
    await settle();
    plugin.settings.oauthToken = "sk-ant-oat-settings-b";
    await saveHarnessSettings(plugin);
    choose("Use Claude this session");
    await pending;

    expect(complete).not.toHaveBeenCalled();
    expect(await app.vault.cachedRead(file)).toBe(before);
    expect(latestEnrichmentActivityMessage(plugin)).toMatch(/changed.*retry/i);
  });

  it("invalidates cached Allow after a live environment key-only rotation", async () => {
    Platform.isMobile = true;
    Platform.isDesktop = false;
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-api-env-a");
    vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "");
    vi.stubEnv("ANTHROPIC_BASE_URL", "https://gateway.example.com/v1");
    const { app, file, plugin } = mobilePlugin({ authMode: "environment", apiKey: "", baseUrl: "" });
    const before = await app.vault.cachedRead(file);
    const opened = vi.spyOn(ChoiceModal.prototype, "open");

    const first = resolvedEnrichDeps(plugin);
    await settle();
    choose("Use Claude this session");
    await first;

    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-api-env-b");
    const complete = vi.spyOn(AnthropicProvider.prototype, "complete").mockResolvedValue(JSON.stringify({
      title: "Private note",
      site: "Vault",
      summary: "Private content.",
    }));
    const pending = plugin.views().enrichInboxItem(file);
    await settle();

    expect(opened).toHaveBeenCalledTimes(2);
    expect(complete).not.toHaveBeenCalled();
    expect(await app.vault.cachedRead(file)).toBe(before);
    choose("Don't send");
    await pending;
    expect(complete).not.toHaveBeenCalled();
    expect(await app.vault.cachedRead(file)).toBe(before);
  });

  it("does not apply an open consent modal after a live environment token-only rotation", async () => {
    Platform.isMobile = true;
    Platform.isDesktop = false;
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "gateway-token-a");
    vi.stubEnv("ANTHROPIC_BASE_URL", "https://gateway.example.com/v1");
    const { app, file, plugin } = mobilePlugin({ authMode: "environment", apiKey: "", baseUrl: "" });
    const before = await app.vault.cachedRead(file);
    const complete = vi.spyOn(AnthropicProvider.prototype, "complete").mockResolvedValue(JSON.stringify({
      title: "Private note",
      site: "Vault",
      summary: "Private content.",
    }));

    const pending = plugin.views().enrichInboxItem(file);
    await settle();
    vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "gateway-token-b");
    choose("Use Claude this session");
    await pending;

    expect(complete).not.toHaveBeenCalled();
    expect(await app.vault.cachedRead(file)).toBe(before);
    expect(latestEnrichmentActivityMessage(plugin)).toMatch(/changed.*retry/i);
  });

  it("scopes cached Deny to the fallback auth context instead of the whole session", async () => {
    Platform.isMobile = true;
    Platform.isDesktop = false;
    const { plugin } = mobilePlugin();
    const opened = vi.spyOn(ChoiceModal.prototype, "open");

    const first = resolvedEnrichDeps(plugin);
    await settle();
    choose("Don't send");
    await expect(first).rejects.toThrow(/not approved/i);

    plugin.settings.authMode = "oauthToken";
    plugin.settings.apiKey = "";
    plugin.settings.oauthToken = "sk-ant-oat-test";
    await saveHarnessSettings(plugin);
    const retry = resolvedEnrichDeps(plugin);
    await settle();

    expect(opened).toHaveBeenCalledTimes(2);
    choose("Don't send");
    await expect(retry).rejects.toThrow(/not approved/i);
  });

  it("invalidates cached Deny when the environment gateway changes without a settings save", async () => {
    Platform.isMobile = true;
    Platform.isDesktop = false;
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-api-gateway-a");
    vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "");
    vi.stubEnv("ANTHROPIC_BASE_URL", "https://gateway-a.example.com/v1");
    const { plugin } = mobilePlugin({ authMode: "environment", apiKey: "", baseUrl: "" });
    const opened = vi.spyOn(ChoiceModal.prototype, "open");

    const first = resolvedEnrichDeps(plugin);
    await settle();
    choose("Don't send");
    await expect(first).rejects.toThrow(/not approved/i);

    vi.stubEnv("ANTHROPIC_BASE_URL", "https://gateway-b.example.com/v1");
    const retry = resolvedEnrichDeps(plugin);
    await settle();

    expect(opened).toHaveBeenCalledTimes(2);
    const copy = (getLastOpenedModal()?.contentEl as unknown as FakeElement)
      .querySelector("p")?.textContent ?? "";
    expect(copy).toContain("https://gateway-b.example.com/v1");
    choose("Don't send");
    await expect(retry).rejects.toThrow(/not approved/i);
  });

  it("invalidates and closes deferred fallback consent on unload before any call or write", async () => {
    Platform.isMobile = true;
    Platform.isDesktop = false;
    const { app, file, plugin, router } = mobilePlugin();
    const before = await app.vault.cachedRead(file);
    const complete = vi.spyOn(router.anthropic, "complete").mockResolvedValue(JSON.stringify({
      title: "Private note",
      site: "Vault",
      summary: "Private content.",
    }));

    const pending = plugin.views().enrichInboxItem(file);
    await settle();
    const modal = getLastOpenedModal() as (ReturnType<typeof getLastOpenedModal> & { closed?: boolean });
    const allow = (modal.contentEl as unknown as FakeElement)
      .querySelectorAll("button")
      .find((button) => button.textContent === "Use Claude this session");
    plugin.onunload();
    const closedOnUnload = modal.closed;
    allow?.dispatchEvent({ type: "click" });
    await pending;

    expect(closedOnUnload).toBe(true);
    expect(complete).not.toHaveBeenCalled();
    expect(await app.vault.cachedRead(file)).toBe(before);
    const consent = (plugin.utilityRouting() as unknown as { consent: { current(context: unknown): unknown } }).consent;
    expect(consent.current(plugin.router().utilityFallbackConsentContext(true))).toBeUndefined();
  });

  it("cancels queued automatic enrichment timers on unload", async () => {
    vi.useFakeTimers();
    Platform.isMobile = true;
    Platform.isDesktop = false;
    const { app, file, plugin, router } = mobilePlugin();
    const before = await app.vault.cachedRead(file);
    const opened = vi.spyOn(ChoiceModal.prototype, "open");
    const complete = vi.spyOn(router.anthropic, "complete").mockResolvedValue("unsafe");

    enrichmentController(plugin).queueEnrich(file);
    plugin.onunload();
    await vi.advanceTimersByTimeAsync(2000);

    expect(opened).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
    expect(await app.vault.cachedRead(file)).toBe(before);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears recently-written expiry timers on unload", async () => {
    vi.useFakeTimers();
    Platform.isMobile = true;
    Platform.isDesktop = false;
    const { file, plugin, router } = mobilePlugin({
      utilityBackend: "custom",
      openaiCompatHost: "https://models.example.com/v1",
      openaiCompatModel: "remote-model",
    });
    vi.spyOn(router.openaiCompat, "complete").mockResolvedValue(JSON.stringify({
      title: "Private note",
      site: "Vault",
      summary: "Private content.",
    }));

    await plugin.views().enrichInboxItem(file);
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    plugin.onunload();

    expect(vi.getTimerCount()).toBe(0);
  });

  it("discards a provider result resolved after unload without a write or marker timer", async () => {
    vi.useFakeTimers();
    Platform.isMobile = true;
    Platform.isDesktop = false;
    const { app, file, plugin, router } = mobilePlugin({
      utilityBackend: "custom",
      openaiCompatHost: "https://models.example.com/v1",
      openaiCompatModel: "remote-model",
    });
    const before = await app.vault.cachedRead(file);
    let finish!: (reply: string) => void;
    const completion = new Promise<string>((resolve) => { finish = resolve; });
    const complete = vi.spyOn(router.openaiCompat, "complete").mockReturnValue(completion);
    const write = vi.spyOn(app.vault, "process");

    const pending = plugin.views().enrichInboxItem(file);
    await settle();
    expect(complete).toHaveBeenCalledTimes(1);
    plugin.onunload();
    plugin.utilityRouting().start();
    finish(JSON.stringify({ title: "Private note", site: "Vault", summary: "Private content." }));
    await pending;

    const state = plugin as unknown as {
      enrichRecentlyWritten: Set<string>;
      enrichRecentlyWrittenExpiryTimers: Map<string, number>;
    };
    expect(await app.vault.cachedRead(file)).toBe(before);
    expect(complete).toHaveBeenCalledTimes(1);
    expect(write).not.toHaveBeenCalled();
    expect(state.enrichRecentlyWritten.size).toBe(0);
    expect(state.enrichRecentlyWrittenExpiryTimers.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("background tag check wiring", () => {
  const idleHook = (classify: ReturnType<typeof vi.fn>) => {
    const { plugin } = mobilePlugin();
    Object.assign(plugin, { _optimize: optimizeFeature({}, { _tags: { classify } }) });
    const controller = enrichmentController(plugin) as unknown as { deps: { onEnrichQueueIdle(): void } };
    return controller.deps.onEnrichQueueIdle;
  };

  it("runs classify in background mode and posts one notice when merges were proposed", async () => {
    clearNotices();
    const classify = vi.fn(async () => ({ judged: 3, merge: 2, keep: 1, failedBatches: 0, dropped: 0 }));
    idleHook(classify)();
    await new Promise((r) => setTimeout(r, 0));
    expect(classify).toHaveBeenCalledWith({ background: true });
    expect(getNoticeMessages()).toEqual(['Tag check: 2 merges proposed. Run "Optimize brain: review tag merges".']);
  });

  it("stays silent when nothing was proposed or the run was skipped", async () => {
    clearNotices();
    idleHook(vi.fn(async () => ({ judged: 0, merge: 0, keep: 0, failedBatches: 0, dropped: 0, skipped: "remote" })))();
    await new Promise((r) => setTimeout(r, 0));
    expect(getNoticeMessages()).toEqual([]);
  });

  it("catches a rejection without a notice", async () => {
    clearNotices();
    const debug = vi.spyOn(console, "debug").mockImplementation(() => {});
    idleHook(vi.fn(async () => { throw new Error("boom"); }))();
    await new Promise((r) => setTimeout(r, 0));
    expect(getNoticeMessages()).toEqual([]);
    expect(debug).toHaveBeenCalled();
    debug.mockRestore();
  });
});
