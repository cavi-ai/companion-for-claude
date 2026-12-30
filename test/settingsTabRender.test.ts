import { describe, expect, it, vi } from "vitest";
import { App, FakeElement, openSettingTab, Platform, Setting, type ButtonComponent, type SettingDefinitionItem, type TextComponent } from "./fakes/obsidian";
import { ClaudeCompanionSettingTab } from "../src/settings";
import { DEFAULT_SETTINGS } from "../src/types";
import { settingsSections } from "../src/settingsItems/navigation";
import { unavailableStore, type SecretStore } from "../src/secrets/store";
import { mcpClientItems } from "../src/settingsItems/mcpClient";
import { readMcpToken } from "../src/secrets/externalMcp";
import type { McpServerConfig } from "../src/types";
import type ClaudeCompanionPlugin from "../src/main";
import { fakeSemantic } from "./fakes/semantic";
import type { SemanticIndexProgress } from "../src/semantic/progress";
import { noPrices, reportedCatalogs } from "./fakes/modelCatalogs";

function stubPlugin(): ClaudeCompanionPlugin & { settings: Record<string, unknown> } {
  const semantic = fakeSemantic();
  const plugin = {
    settings: structuredClone(DEFAULT_SETTINGS),
    saveSettings: async () => {},
    onSettingsChanged: () => () => {},
    modelCatalogs: reportedCatalogs, modelPrices: noPrices,
    router: () => ({
      chatProvider: () => ({ provider: { id: "anthropic", label: "Claude (Anthropic API)" }, model: "claude-test" }), providerLabel: () => "Claude API", 
      anthropic: { hasCredentials: () => true, test: async () => ({ ok: true, detail: "" }) },
      ollama: { listModels: async () => [], capabilities: async () => [], test: async () => ({ ok: true, detail: "" }) },
      openaiCompat: { listModels: async () => [], test: async () => ({ ok: true, detail: "" }) },
      claudeCli: { probe: () => null, hasCredentials: () => false, test: async () => ({ ok: false, detail: "" }), refresh: async () => ({ ok: false, detail: "" }) },
      codexCli: { probe: () => null, hasCredentials: () => false, test: async () => ({ ok: false, detail: "" }), refresh: async () => ({ ok: false, detail: "" }) },
      opencodeCli: { probe: () => null, hasCredentials: () => false, test: async () => ({ ok: false, detail: "" }), refresh: async () => ({ ok: false, detail: "" }) },
      agyCli: { probe: () => null, hasCredentials: () => false, test: async () => ({ ok: false, detail: "" }), refresh: async () => ({ ok: false, detail: "" }) },
    }),
    secrets: () => unavailableStore(),
    secretsWriteFailures: () => [],
    externalMcp: () => ({ errorFor: () => null, test: async () => ({ ok: true }) }),
    mcpRunning: () => false,
    semantic: () => semantic,
    activity: { snapshot: () => ({ records: [{ kind: "semantic-index", title: "Building semantic index", state: "succeeded" }] }) },
    ontology: () => undefined,
    clipperSetup: () => ({ templatesStale: () => false }),
    refreshViews: () => {},
    onboarding: () => ({ loadOntologyOnStart: async () => {}, openSetupWizard: vi.fn() }),
    desktopIntegrations: () => ({ open: () => {} }),
    publishing: () => ({
      publishedItems: () => [],
      unpublishItem: async () => {},
      testPublishToken: async () => ({ ok: true, message: "" }),
    }),
  };
  return plugin as unknown as ClaudeCompanionPlugin & { settings: Record<string, unknown> };
}

/** Every definition in the tree, groups and pages flattened away. */
function flatten(items: SettingDefinitionItem[]): SettingDefinitionItem[] {
  return items.flatMap((item) => (item.items ? [item, ...flatten(item.items)] : [item]));
}

function definitionsOf(plugin: ReturnType<typeof stubPlugin> = stubPlugin()): SettingDefinitionItem[] {
  const tab = new ClaudeCompanionSettingTab(new App() as never, plugin);
  return tab.getSettingsCatalog() as unknown as SettingDefinitionItem[];
}

describe("settings definitions", () => {
  it("keeps every available control in the shared navigation catalog", () => {
    const catalog = definitionsOf();
    const keys = (items: SettingDefinitionItem[]): string[] => items.flatMap((item) => {
      if (typeof item.visible === "function" ? !item.visible() : item.visible === false) return [];
      return item.items ? keys(item.items) : item.control && item.control.key !== "settingsShowAdvanced" ? [item.control.key] : [];
    });
    const sections = settingsSections(catalog as never);
    expect(keys(sections.flatMap((section) => section.items) as unknown as SettingDefinitionItem[]).sort()).toEqual(keys(catalog).sort());
  });
  it("declares a name on every searchable row", () => {
    const rows = flatten(definitionsOf()).filter((item) => item.type !== "group");
    expect(rows.length).toBeGreaterThan(50);
    for (const row of rows) expect(row.name, JSON.stringify(row)).toBeTruthy();
  });

  it("binds every control to a real settings key", () => {
    const controls = flatten(definitionsOf()).flatMap((item) => (item.control ? [item.control] : []));
    expect(controls.length).toBeGreaterThan(30);
    for (const control of controls) {
      expect(DEFAULT_SETTINGS, `unknown settings key: ${control.key}`).toHaveProperty(control.key);
    }
    // A dropdown with no options would render an empty, unusable control.
    for (const control of controls.filter((c) => c.type === "dropdown")) {
      expect(Object.keys(control.options ?? {}).length, control.key).toBeGreaterThan(0);
    }
  });

  it("gates every desktop-only page behind a visibility predicate", () => {
    const pages = flatten(definitionsOf()).filter((item) => item.type === "page");
    const desktopOnly = ["Agent bridge — MCP server (desktop)", "Session memory"];
    for (const name of desktopOnly) {
      const page = pages.find((p) => p.name === name);
      expect(page, `missing page: ${name}`).toBeDefined();
      expect(typeof page?.visible, name).toBe("function");
    }
  });

  it("selects one session host without changing the others", async () => {
    const plugin = stubPlugin();
    const tab = new ClaudeCompanionSettingTab(new App() as never, plugin);
    await tab.setControlValue("memorySessionHosts.codex", true);
    expect(plugin.settings.memorySessionHosts).toEqual({ "claude-code": true, codex: true, opencode: false });
    await tab.setControlValue("memorySessionHosts.claude-code", false);
    expect(tab.getControlValue("memorySessionHosts.claude-code")).toBe(false);
    expect(tab.getControlValue("memorySessionHosts.codex")).toBe(true);
    expect(DEFAULT_SETTINGS.memorySessionHosts.codex).toBe(false);
  });

  it("round-trips a control through get/setControlValue, including the codec keys", async () => {
    const plugin = stubPlugin();
    const tab = new ClaudeCompanionSettingTab(new App() as never, plugin);

    await tab.setControlValue("agentAllowWrites", true);
    expect(tab.getControlValue("agentAllowWrites")).toBe(true);
    await tab.setControlValue("standingOrdersEnabled", false);
    expect(tab.getControlValue("standingOrdersEnabled")).toBe(false);

    // Folder fields fall back to their default when emptied.
    await tab.setControlValue("chatFolder", "   ");
    expect(plugin.settings.chatFolder).toBe("Claude/Chats");

    // Tag fields are comma-separated in the control and string[] in settings.
    await tab.setControlValue("artifactBaseTags", "one, two ,, three");
    expect(plugin.settings.artifactBaseTags).toEqual(["one", "two", "three"]);
    expect(tab.getControlValue("artifactBaseTags")).toBe("one, two, three");
  });

  it("keeps YouTube caption retrieval opt-in when automatic enrichment is enabled", async () => {
    const plugin = stubPlugin();
    const tab = new ClaudeCompanionSettingTab(new App() as never, plugin);
    const capture = settingsSections(tab.getSettingsCatalog()).find((section) => section.id === "capture");
    expect(capture?.items).toContainEqual(expect.objectContaining({
      name: "Fetch YouTube captions",
      control: { type: "toggle", key: "sourceFetchYoutubeCaptions" },
    }));
    await tab.setControlValue("sourceEnrichOnCreate", true);
    expect(plugin.settings.sourceCaptureConsent).toBe("allow");
    expect(tab.getControlValue("sourceFetchYoutubeCaptions")).toBe(false);
    await tab.setControlValue("sourceFetchYoutubeCaptions", true);
    expect(plugin.settings.sourceFetchYoutubeCaptions).toBe(true);
  });

  it("edits the new-chat context defaults through nested codec keys", async () => {
    const plugin = stubPlugin();
    const tab = new ClaudeCompanionSettingTab(new App() as never, plugin);
    const context = plugin.settings.context as { activeNote: boolean; searchVault: boolean };

    expect(tab.getControlValue("context.activeNote")).toBe(context.activeNote);
    await tab.setControlValue("context.searchVault", true);
    expect(context.searchVault).toBe(true);
    await tab.setControlValue("context.activeNote", false);
    expect(context.activeNote).toBe(false);
    expect(tab.getControlValue("context.activeNote")).toBe(false);
  });

  it("has no prose-only rows", () => {
    const plugin = stubPlugin();
    plugin.settings.settingsShowAdvanced = true;
    const keptPages = ["What this plugin accesses (privacy)", "Desktop-only features"];
    const scoped = definitionsOf(plugin).flatMap((g) => (g.items ?? []).filter((i) => !keptPages.includes(i.name ?? "")));
    const rows = flatten(scoped).filter((i) => i.type !== "group" && i.type !== "page" && i.type !== "list");
    const prose = rows.filter((r) => !r.control && !(r as { render?: unknown }).render && !(r as { action?: unknown }).action);
    expect(prose.map((r) => r.name)).toEqual([]);
  });

  it("folds the prose into page descriptions", () => {
    const plugin = stubPlugin();
    plugin.settings.settingsShowAdvanced = true;
    const pages = flatten(definitionsOf(plugin)).filter((i) => i.type === "page");
    const names = [
      "Agent (act on your vault)", "Agent bridge — MCP server (desktop)", "External tools — MCP client",
      "Cloud (experimental)", "Local models (Ollama & endpoints)",
      "Source capture (typed clips)", "Research Desk & discovery", "Session memory",
    ];
    for (const name of names) {
      const page = pages.find((p) => p.name === name);
      expect(typeof (page as { desc?: unknown } | undefined)?.desc === "string" && ((page as { desc: string }).desc.length > 0), name).toBe(true);
    }
  });

  it("keeps the cloud dispatch privacy wording on the page description", () => {
    const plugin = stubPlugin();
    plugin.settings.settingsShowAdvanced = true;
    const page = flatten(definitionsOf(plugin)).find((i) => i.type === "page" && i.name === "Cloud (experimental)") as { desc?: string };
    expect(page.desc).toContain(
      "⚠️ Unlike the local bridge, this sends your prompt + attached note context to Anthropic's cloud and runs against your vault's Git repo. "
        + "Stored locally in this vault's plugin data. Use a private repo.",
    );
  });

  it("merges cloud and storage pages", () => {
    const plugin = stubPlugin();
    plugin.settings.settingsShowAdvanced = true;
    const names = flatten(definitionsOf(plugin)).filter((i) => i.type === "page").map((p) => p.name);
    expect(names).toEqual(expect.arrayContaining(["Cloud (experimental)", "Files & tags"]));
    for (const old of ["Agent in the cloud (mobile-friendly)", "Cloud replies (pull from repo)", "Storage", "Indexing & tags"]) expect(names).not.toContain(old);
  });

  it("keeps cloud controls in the full catalog regardless of the old advanced toggle", () => {
    const cloudPage = (plugin: ReturnType<typeof stubPlugin>) =>
      flatten(definitionsOf(plugin)).find((i) => i.type === "page" && i.name === "Cloud (experimental)") as { visible?: boolean | (() => boolean) };
    const visible = (page: { visible?: boolean | (() => boolean) }) => (typeof page.visible === "function" ? page.visible() : page.visible ?? true);
    const off = stubPlugin();
    expect(visible(cloudPage(off))).toBe(true);
    const on = stubPlugin();
    on.settings.cloudDispatchEnabled = true;
    expect(visible(cloudPage(on))).toBe(true);
  });

  it("hides the enrichment diagnostics switch but keeps the setting", () => {
    const plugin = stubPlugin();
    plugin.settings.settingsShowAdvanced = true;
    const keys = flatten(definitionsOf(plugin)).flatMap((item) => (item.control ? [item.control.key] : []));
    expect(keys).not.toContain("enrichmentDiagnostics");
    expect(DEFAULT_SETTINGS.enrichmentDiagnostics).toBe(false);
  });

  it("declares the four new-chat context rows", () => {
    const plugin = stubPlugin();
    plugin.settings.settingsShowAdvanced = true;
    const keys = flatten(definitionsOf(plugin)).flatMap((item) => (item.control ? [item.control.key] : []));
    expect(keys).toEqual(expect.arrayContaining(["context.activeNote", "context.selection", "context.linkedNotes", "context.searchVault"]));
  });
});

describe("Research Desk & discovery page", () => {
  it("lists the research model first with four options and one control", () => {
    const all = flatten(definitionsOf());
    const page = all.find((i) => i.name === "Research Desk & discovery");
    expect(page?.items?.[0]?.name).toBe("Research model");
    const control = page?.items?.[0]?.control as { key: string; options: Record<string, string> };
    expect(control.key).toBe("researchModel");
    expect(Object.keys(control.options)).toEqual(["chat", "claude", "local", "off"]);
    expect(control.options.chat).toBe("Same as chat — Claude API · claude-test");
    const names = all.map((i) => i.name);
    expect(names).not.toContain("Research intelligence narrator");
    expect(names).not.toContain("Discovery reranker");
    expect(names).not.toContain("Scholarly discovery");
  });
});

describe("settings tab render", () => {
  function click(container: FakeElement, text: string): void {
    const button = container.querySelectorAll("button").find((element) => element.textContent === text || element.querySelectorAll("span").some((span) => span.textContent === text));
    expect(button, text).toBeDefined();
    button!.dispatchEvent({ type: "click" });
  }

  it("opens directly on editable provider controls and exposes capture settings in one navigation step", () => {
    const tab = new ClaudeCompanionSettingTab(new App() as never, stubPlugin());
    const container = tab.containerEl as unknown as FakeElement;
    expect(container.classList.has("cc-settings-surface")).toBe(true);
    openSettingTab(tab);
    expect(container.querySelectorAll(".setting-item-name").map((el) => el.textContent)).toContain("Anthropic API key");
    expect(container.querySelectorAll(".cc-settings-disclosure")).toHaveLength(0);
    click(container, "Capture & search");
    expect(container.querySelectorAll(".setting-item-name").map((el) => el.textContent)).toContain("Auto-enrich on create");
    click(container, "Back");
    expect(container.querySelectorAll(".setting-item-name").map((el) => el.textContent)).toContain("Anthropic API key");
  });

  it("searches controls across categories and returns to the current category", () => {
    const tab = new ClaudeCompanionSettingTab(new App() as never, stubPlugin());
    const container = tab.containerEl as unknown as FakeElement;
    openSettingTab(tab);
    click(container, "Vault access");
    const input = container.querySelector("input")!;
    input.value = "Max response tokens";
    input.dispatchEvent({ type: "input" });
    expect(container.querySelectorAll(".setting-item-name").map((el) => el.textContent)).toContain("Max response tokens");
    click(container, "Back");
    expect(container.querySelectorAll(".setting-item-name").map((el) => el.textContent)).toContain("Read and search notes");
    expect(container.querySelector("input")?.value).toBe("");
  });

  it("renders on mobile with the desktop-only pages withheld", () => {
    Platform.isMobile = true;
    Platform.isDesktop = false;
    try {
      const plugin = stubPlugin();
      plugin.settings.settingsShowAdvanced = true;
      const tab = new ClaudeCompanionSettingTab(new App() as never, plugin);
      expect(() => openSettingTab(tab)).not.toThrow();
      const names = (tab.containerEl as unknown as FakeElement)
        .querySelectorAll(".setting-item-name")
        .map((el) => el.textContent);
      expect(names).not.toContain("Enable MCP server");
      const backend = flatten(definitionsOf(stubPlugin())).find((d) => (d.control as { key?: string } | undefined)?.key === "chatBackend");
      expect(Object.keys((backend?.control as { options: Record<string, string> }).options)).not.toContain("claude-cli");
      expect(names).not.toContain("Codex model");
      expect(names).not.toContain("OpenCode model");
      expect(names).not.toContain("Let Claude use vault tools");
    } finally {
      Platform.isMobile = false;
      Platform.isDesktop = true;
    }
  });
});

describe("rich settings details", () => {
  it("keeps a populated CLI status beneath its label and Check action", () => {
    const plugin = stubPlugin();
    const router = plugin.router();
    router.codexCli.probe = () => ({ loggedIn: true, version: "1.2.3", method: "API key", executable: "/opt/tools/codex" }) as never;
    plugin.router = () => router;
    const row = flatten(definitionsOf(plugin)).find((item) => item.name === "Codex")!;
    const setting = new Setting(new FakeElement() as unknown as HTMLElement);
    row.render!(setting, undefined);
    const detail = setting.settingEl.querySelector(".cc-setting-detail")!;
    expect(detail.parent).toBe(setting.settingEl);
    expect(detail.getAttribute("role")).toBe("status");
    expect(detail.textContent).toContain("/opt/tools/codex");
    expect(setting.controlEl.querySelector("button")?.textContent).toBe("Check Codex");
    expect(setting.controlEl.querySelector(".cc-setting-detail")).toBeNull();
  });

  it("stacks masked MCP snippets in one detail slot with independent Copy actions", () => {
    const plugin = stubPlugin();
    plugin.settings.mcpEnabled = true;
    plugin.settings.mcpToken = "test-secret-token-never-rendered";
    const row = flatten(definitionsOf(plugin)).find((item) => item.name === "Connection snippets")!;
    const setting = new Setting(new FakeElement() as unknown as HTMLElement);
    row.render!(setting, undefined);
    const detail = setting.settingEl.querySelector(".cc-setting-detail")!;
    expect(detail.parent).toBe(setting.settingEl);
    expect(detail.querySelectorAll(".cc-snippet")).toHaveLength(6);
    expect(detail.querySelectorAll(".cc-snippet-copy").map((button) => button.getAttribute("aria-label"))).toEqual(["Copy Claude Code", "Copy Claude Desktop", "Copy Antigravity", "Copy Codex", "Copy OpenCode", "Copy Gemini CLI"]);
    const code = detail.querySelectorAll("code").map((element) => element.textContent).join("\n");
    expect(code).not.toContain("test-secret-token-never-rendered");
    expect(code).toContain("127.0.0.1");
  });

  it("reuses snippet details when the native host renders an existing row again", () => {
    const plugin = stubPlugin();
    plugin.settings.mcpEnabled = true;
    plugin.settings.mcpToken = "test-token";
    const row = flatten(definitionsOf(plugin)).find((item) => item.name === "Connection snippets")!;
    const setting = new Setting(new FakeElement() as unknown as HTMLElement);
    row.render!(setting, undefined);
    const first = setting.settingEl.querySelector(".cc-setting-snippets");
    setting.controlEl.empty();
    row.render!(setting, undefined);
    expect(setting.settingEl.querySelectorAll(".cc-setting-snippets")).toHaveLength(1);
    expect(setting.settingEl.querySelector(".cc-setting-snippets")).toBe(first);
    expect(setting.settingEl.querySelectorAll(".cc-snippet")).toHaveLength(6);
    plugin.settings.mcpToken = "";
    row.render!(setting, undefined);
    expect(setting.settingEl.querySelectorAll(".cc-snippet")).toHaveLength(0);
  });

  it("keeps one current status detail when connection rows are reused", () => {
    const plugin = stubPlugin();
    for (const name of ["Anthropic API key", "Environment credential", "Save & test connection", "Bridge status"]) {
      const row = flatten(definitionsOf(plugin)).find((item) => item.name === name)!;
      const setting = new Setting(new FakeElement() as unknown as HTMLElement);
      row.render!(setting, undefined);
      const first = setting.settingEl.querySelector(".cc-conn-status");
      setting.controlEl.empty();
      row.render!(setting, undefined);
      expect(setting.settingEl.querySelectorAll(".cc-conn-status"), name).toHaveLength(1);
      expect(setting.settingEl.querySelector(".cc-conn-status"), name).toBe(first);
    }
  });

  it("gives the system prompt eight editable lines without changing scalar controls", () => {
    const definitions = flatten(definitionsOf());
    expect(definitions.find((item) => item.name === "System prompt")?.control).toMatchObject({ type: "textarea", key: "systemPrompt", rows: 8 });
    expect(definitions.find((item) => item.name === "Context character budget")?.control).toMatchObject({ type: "number", key: "contextCharBudget" });
  });
});

describe("semantic settings action feedback", () => {
  it.each([
    { state: "succeeded", label: "Index ready" },
    { state: "failed", label: "Index stopped" },
    { state: "cancelled", label: "Index stopped" },
  ] as const)("keeps a $state rebuild result when reopened index statistics arrive", async ({ state, label }) => {
    const plugin = stubPlugin();
    plugin.settings.semanticEnabled = true;
    let finishStats!: (stats: { notes: number; chunks: number }) => void;
    const stats = new Promise<{ notes: number; chunks: number }>((resolve) => { finishStats = resolve; });
    plugin.semantic().indexer = () => ({ stats: () => stats }) as never;
    plugin.semantic().subscribeBuildProgress = (listener) => {
      listener({ state, phase: "saving", startedAt: 0, finishedAt: 1000,
        filesCompleted: 1, totalFiles: 1, chunksEmbedded: 2, completedFileChunks: 2,
        currentFileChunksCompleted: 2, currentFileChunksTotal: 2 });
      return () => {};
    };
    const row = flatten(definitionsOf(plugin)).find((item) => item.name === "Rebuild index")!;
    const setting = new Setting(new FakeElement() as unknown as HTMLElement);
    const cleanup = row.render!(setting, undefined) as () => void;
    const status = setting.settingEl.querySelectorAll(".cc-semantic-index-status")[0]!;
    expect(status.textContent).toContain(label);

    finishStats({ notes: 9, chunks: 99 });
    await stats;
    expect(status.textContent).toContain(label);
    cleanup();
  });

  it("shows live chunks, elapsed time, and ETA when reopened, and cleans up on close", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(70_000);
      const plugin = stubPlugin();
      plugin.settings.semanticEnabled = true;
      let current: SemanticIndexProgress = { state: "running", phase: "embedding", startedAt: 0,
        filesCompleted: 3, totalFiles: 10, chunksEmbedded: 35, completedFileChunks: 30,
        currentFileChunksCompleted: 5, currentFileChunksTotal: 20 };
      let listener: (progress: SemanticIndexProgress | null) => void = () => {};
      const unsubscribe = vi.fn();
      plugin.semantic().buildProgress = () => current;
      plugin.semantic().subscribeBuildProgress = (callback) => { listener = callback; callback(current); return unsubscribe; };
      const row = flatten(definitionsOf(plugin)).find((item) => item.name === "Rebuild index")!;
      const setting = new Setting(new FakeElement() as unknown as HTMLElement);
      const cleanup = row.render!(setting, undefined);
      const status = setting.settingEl.querySelectorAll(".cc-semantic-index-status")[0]!;
      const button = setting.components[0] as ButtonComponent;
      expect(status.textContent).toContain("35 chunks embedded · 3/10 notes");
      expect(status.textContent).toContain("Elapsed: 1m 10s");
      expect(status.textContent).toContain("Estimated remaining: ~2m 30s");
      expect(button.buttonEl.disabled).toBe(true);
      await Promise.resolve();
      expect(status.textContent).toContain("35 chunks embedded");
      current = { ...current, chunksEmbedded: 36, currentFileChunksCompleted: 6 };
      listener(current);
      vi.advanceTimersByTime(1000);
      expect(status.textContent).toContain("36 chunks embedded");
      expect(status.textContent).toContain("Elapsed: 1m 11s");
      expect(typeof cleanup).toBe("function");
      (cleanup as () => void)();
      expect(unsubscribe).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reuses the index status instead of showing conflicting counts", () => {
    const plugin = stubPlugin();
    plugin.settings.semanticEnabled = true;
    const row = flatten(definitionsOf(plugin)).find((item) => item.name === "Rebuild index")!;
    const setting = new Setting(new FakeElement() as unknown as HTMLElement);
    setting.settingEl.createDiv({ cls: "cc-conn-status", text: "Index: 65 note(s), 694 chunk(s)." });

    row.render!(setting, undefined);

    expect(setting.settingEl.querySelectorAll(".cc-conn-status")).toHaveLength(1);
  });

  for (const engine of ["builtin", "ollama"] as const) {
    it(`shows a busy button and live status while ${engine} rebuilds`, async () => {
      const plugin = stubPlugin();
      plugin.settings.semanticEnabled = true;
      plugin.settings.embeddingEngine = engine;
      let finish!: () => void;
      plugin.semantic().rebuildSemanticIndex = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
      plugin.semantic().indexer = () => ({ stats: async () => ({ notes: 2, chunks: 4 }) }) as never;
      const row = flatten(definitionsOf(plugin)).find((item) => item.name === "Rebuild index")!;
      const setting = new Setting(new FakeElement() as unknown as HTMLElement);
      row.render!(setting, undefined);
      const button = setting.components[0] as ButtonComponent;
      const status = setting.settingEl.querySelectorAll(".cc-semantic-index-status")[0]!;

      button.simulateClick();
      button.simulateClick();
      expect(plugin.semantic().rebuildSemanticIndex).toHaveBeenCalledTimes(1);
      expect(button.buttonEl.textContent).toBe("Rebuilding…");
      expect(button.buttonEl.getAttribute("aria-busy")).toBe("true");
      expect(button.buttonEl.disabled).toBe(true);
      expect(status.textContent).toBe("Rebuilding index…");

      finish();
      await vi.waitFor(() => expect(button.buttonEl.textContent).toBe("Rebuild"));
      expect(button.buttonEl.getAttribute("aria-busy")).toBe("false");
      expect(button.buttonEl.disabled).toBe(false);
      expect(status.textContent).toContain("2 note(s), 4 chunk(s)");
    });
  }

  it("shows a busy button while the built-in model loads and restores it afterward", async () => {
    const plugin = stubPlugin();
    plugin.settings.semanticEnabled = true;
    plugin.settings.embeddingEngine = "builtin";
    let finish!: () => void;
    let loaded = false;
    const download = vi.fn(() => new Promise<void>((resolve) => { finish = () => { loaded = true; resolve(); }; }));
    plugin.semantic().builtinModelCached = async () => false;
    plugin.semantic().builtinEmbedder = () => ({
      backend: () => loaded ? "wasm" : null,
      download,
    }) as never;
    const row = flatten(definitionsOf(plugin)).find((item) => item.name === "Embedding model")!;
    const setting = new Setting(new FakeElement() as unknown as HTMLElement);
    row.render!(setting, undefined);
    const button = setting.components[1] as ButtonComponent;
    const status = setting.settingEl.querySelectorAll(".cc-conn-status")[0]!;

    button.simulateClick();
    button.simulateClick();
    expect(download).toHaveBeenCalledTimes(1);
    expect(button.buttonEl.textContent).toBe("Downloading…");
    expect(button.buttonEl.getAttribute("aria-busy")).toBe("true");
    expect(button.buttonEl.disabled).toBe(true);
    expect(status.textContent).toContain("Downloading");

    finish();
    await vi.waitFor(() => expect(button.buttonEl.textContent).toBe("Re-check"));
    expect(button.buttonEl.getAttribute("aria-busy")).toBe("false");
    expect(button.buttonEl.disabled).toBe(false);
    expect(status.textContent).toContain("Model ready");
  });

  it("keeps model buttons responsive when clearing the built-in cache fails", async () => {
    const plugin = stubPlugin();
    plugin.settings.semanticEnabled = true;
    plugin.settings.embeddingEngine = "builtin";
    let fail!: (error: Error) => void;
    plugin.semantic().clearBuiltinModel = vi.fn(() => new Promise<number>((_resolve, reject) => { fail = reject; }));
    const row = flatten(definitionsOf(plugin)).find((item) => item.name === "Embedding model")!;
    const setting = new Setting(new FakeElement() as unknown as HTMLElement);
    row.render!(setting, undefined);
    const clear = setting.components[0] as ButtonComponent;
    const load = setting.components[1] as ButtonComponent;
    const status = setting.settingEl.querySelectorAll(".cc-conn-status")[0]!;

    clear.simulateClick();
    clear.simulateClick();
    expect(plugin.semantic().clearBuiltinModel).toHaveBeenCalledTimes(1);
    expect(clear.buttonEl.textContent).toBe("Clearing…");
    expect(clear.buttonEl.getAttribute("aria-busy")).toBe("true");
    expect(clear.buttonEl.disabled).toBe(true);
    expect(load.buttonEl.disabled).toBe(true);

    fail(new Error("cache locked"));
    await vi.waitFor(() => expect(status.textContent).toContain("Clear failed: cache locked"));
    expect(clear.buttonEl.textContent).toBe("Clear");
    expect(clear.buttonEl.disabled).toBe(false);
    expect(load.buttonEl.disabled).toBe(false);
  });

  it("reports a failed rebuild and enables retry", async () => {
    const plugin = stubPlugin();
    plugin.settings.semanticEnabled = true;
    plugin.settings.embeddingEngine = "ollama";
    plugin.semantic().rebuildSemanticIndex = async () => {};
    plugin.semantic().indexer = () => ({ stats: async () => ({ notes: 0, chunks: 0 }) }) as never;
    Object.assign(plugin, {
      activity: { snapshot: () => ({ records: [{ kind: "semantic-index", title: "Building semantic index", state: "needs-attention" }] }) },
    });
    const row = flatten(definitionsOf(plugin)).find((item) => item.name === "Rebuild index")!;
    const setting = new Setting(new FakeElement() as unknown as HTMLElement);
    row.render!(setting, undefined);
    const button = setting.components[0] as ButtonComponent;
    const status = setting.settingEl.querySelectorAll(".cc-semantic-index-status")[0]!;

    button.simulateClick();
    await vi.waitFor(() => expect(status.textContent).toContain("needs attention"));
    expect(button.buttonEl.disabled).toBe(false);
    expect(status.classList.has("is-err")).toBe(true);
  });
});

describe("Claude Code backend settings", () => {
  it("offers claude-cli in the chat backend dropdown, renders a status row, and warns that it covers chat only", () => {
    const defs = flatten(definitionsOf());
    const backend = defs.find((d) => (d.control as { key?: string } | undefined)?.key === "chatBackend") as { control: { options: Record<string, string> } } | undefined;
    expect(backend?.control.options["claude-cli"]).toBe("Claude Code — your subscription (desktop)");
    const status = defs.find((d) => d.name === "Claude Code") as { render?: unknown } | undefined;
    expect(typeof status?.render).toBe("function");
    const utility = defs.find((d) => (d.control as { key?: string } | undefined)?.key === "utilityBackend") as { desc?: string } | undefined;
    expect(utility?.desc).toContain("covers chat only");
  });

  it("hides the connect callout on the Claude Code backend when the CLI is signed in", () => {
    const plugin = stubPlugin();
    plugin.router = () => ({
      chatProvider: () => ({ provider: { id: "anthropic", label: "Claude (Anthropic API)" }, model: "claude-test" }), providerLabel: () => "Claude API", 
      chatBackend: "claude-cli",
      anthropic: { hasCredentials: () => false },
      claudeCli: { hasCredentials: () => true },
      codexCli: { hasCredentials: () => false },
      opencodeCli: { hasCredentials: () => false },
    }) as never;
    const item = flatten(definitionsOf(plugin)).find((i) => i.name === "Step 1 — connect to Claude");
    expect(item?.visible?.()).toBe(false);
  });

  it("shows the connect callout on the Claude Code backend when the CLI is signed out", () => {
    const plugin = stubPlugin();
    plugin.router = () => ({
      chatProvider: () => ({ provider: { id: "anthropic", label: "Claude (Anthropic API)" }, model: "claude-test" }), providerLabel: () => "Claude API", 
      chatBackend: "claude-cli",
      anthropic: { hasCredentials: () => false },
      claudeCli: { hasCredentials: () => false },
      codexCli: { hasCredentials: () => false },
      opencodeCli: { hasCredentials: () => false },
    }) as never;
    const item = flatten(definitionsOf(plugin)).find((i) => i.name === "Step 1 — connect to Claude");
    expect(item?.visible?.()).toBe(true);
  });

  it("names what keeps the installed CLI from running when the check found a problem", () => {
    const text = (probe: { problem?: string } | null): string => {
      const plugin = stubPlugin();
      plugin.settings.chatBackend = "codex-cli";
      plugin.router = () => ({
        chatProvider: () => ({ provider: { id: "codex-cli", label: "Codex" }, model: "" }), providerLabel: () => "Codex",
        codexCli: { hasCredentials: () => false, probe: () => probe },
      }) as never;
      const item = flatten(definitionsOf(plugin)).find((i) => i.name === "Step 1 — connect to Claude");
      const setting = new Setting(new FakeElement() as unknown as HTMLElement);
      item!.render!(setting, undefined);
      return (setting.settingEl as unknown as FakeElement).querySelectorAll("p").map((p) => p.textContent).join(" ");
    };
    const problem = text({ problem: "Codex 9.9.9 does not support --json." });
    expect(problem).toContain("Codex 9.9.9 does not support --json.");
    expect(problem).not.toContain("not signed in");
    expect(text(null)).toContain("Codex is not signed in. Run `codex login` in a terminal.");
  });

  it("renders Desktop integrations as a plain settings button", () => {
    const plugin = stubPlugin();
    const item = flatten(definitionsOf(plugin)).find((i) => i.name === "Desktop integrations");
    expect(item?.render).toBeTypeOf("function");
    const setting = new Setting(new FakeElement() as unknown as HTMLElement);
    item!.render!(setting, undefined);
    const button = (setting.settingEl as unknown as FakeElement).querySelectorAll("button")[0];
    expect(button?.textContent).toBe("Set up");
    expect(button?.classList?.has("cc-settings-desktop-integrations") ?? false).toBe(false);
  });
});

describe("external HTTP MCP SecretStorage bearer token", () => {
  function memoryStore(setResult = true) {
    const data = new Map<string, string>();
    const store: SecretStore = {
      available: () => true,
      get: (id) => data.get(id) ?? null,
      set: (id, value) => {
        if (!setResult) return false;
        data.set(id, value);
        return true;
      },
    };
    return { data, store };
  }

  function renderServer(server: McpServerConfig, store?: SecretStore) {
    const settings = { ...structuredClone(DEFAULT_SETTINGS), mcpClientServers: [server] };
    const saveSettings = vi.fn(async () => {});
    const invalidate = vi.fn();
    const update = vi.fn();
    const plugin = {
      settings,
      saveSettings,
      externalMcp: () => ({ invalidate, errorFor: () => undefined, test: async () => ({ ok: true, message: "ok" }) }) as never,
      ...(store ? { secrets: () => store } : {}),
    };
    const textByName = new Map<string, TextComponent>();
    const origAddText = Setting.prototype.addText;
    const addTextSpy = vi.spyOn(Setting.prototype, "addText").mockImplementation(function (this: Setting, cb) {
      const result = origAddText.call(this, cb);
      const comp = this.components.at(-1) as TextComponent | undefined;
      if (comp) textByName.set(this.nameEl.textContent, comp);
      return result;
    });
    const setting = new Setting(new FakeElement() as unknown as HTMLElement);
    try {
      const items = mcpClientItems({ plugin, update });
      items[0]!.render!(setting, undefined as never);
    } finally {
      addTextSpy.mockRestore();
    }
    return { settings, saveSettings, update, setting, textByName, invalidate };
  }

  const docs = (): McpServerConfig => ({ name: "Docs", enabled: true, transport: "http", url: "https://example.test/mcp", command: "", args: "" });

  it("never reads, replaces or removes unrelated keychain entries supplied by synced settings", () => {
    const { data, store } = memoryStore();
    const get = vi.spyOn(store, "get");
    const id = "claude-companion-api-key";
    data.set(id, "unrelated");
    const server = { ...docs(), authSecretId: id };
    const page = renderServer(server, store);
    page.textByName.get("Bearer token")!.simulateInput("replacement");
    expect(server.authSecretId).not.toBe(id);
    server.authSecretId = id;
    page.textByName.get("Bearer token")!.simulateInput("");
    server.authSecretId = id;
    page.setting.settingEl.querySelectorAll("button").find((b) => b.textContent === "Remove")!.dispatchEvent({ type: "click" });
    expect(get).not.toHaveBeenCalledWith(id);
    expect(data.get(id)).toBe("unrelated");
  });

  it("keeps separate credentials when a renamed server's display name is reused", () => {
    const { data, store } = memoryStore();
    const archive = docs();
    const page = renderServer(archive, store);
    page.textByName.get("Bearer token")!.simulateInput("original");
    const id = archive.authSecretId!;
    const stored = data.get(id);
    page.textByName.get("Name")!.simulateInput("Archive");
    const other = docs();
    const second = renderServer(other, store);
    second.textByName.get("Bearer token")!.simulateInput("second");
    expect(other.authSecretId).not.toBe(id);
    second.textByName.get("Bearer token")!.simulateInput("");
    expect(archive.authSecretId).toBe(id);
    expect(data.get(id)).toBe(stored);
  });

  it("invalidates the session on rotation and drops the credential on a URL edit", () => {
    const { data, store } = memoryStore();
    const server = docs();
    const page = renderServer(server, store);
    const token = page.textByName.get("Bearer token")!;
    token.simulateInput("first");
    const id = server.authSecretId!;
    page.invalidate.mockClear();
    token.simulateInput("rotated");
    expect(page.invalidate).toHaveBeenCalledWith("Docs");
    expect(server.authSecretId).toBe(id);
    page.textByName.get("Server URL")!.simulateInput("https://example.test/other");
    expect(server.authSecretId).toBeUndefined();
    expect(data.get(id)).toBe("");
    expect(token.inputEl.value).toBe("");
  });

  it("does not adopt or erase a keychain entry after a synced endpoint change", () => {
    const { store } = memoryStore();
    const original = docs();
    renderServer(original, store).textByName.get("Bearer token")!.simulateInput("original");
    const edited = { ...original, url: "https://other.test/mcp" };
    expect(readMcpToken(store, edited)).toBeUndefined();
    const page = renderServer(edited, store);
    const field = page.textByName.get("Bearer token")!;
    expect(field.inputEl.getAttribute("placeholder")).not.toContain("Saved");
    field.simulateInput("replacement");
    expect(edited.authSecretId).not.toBe(original.authSecretId);
    expect(readMcpToken(store, original)).toBe("original");
    expect(readMcpToken(store, edited)).toBe("replacement");
  });

  it("withholds the bearer token input when secrets are unavailable, omitted, or transport is stdio", () => {
    const httpServer: McpServerConfig = { name: "Docs", enabled: true, transport: "http", url: "https://example.test/mcp", command: "", args: "" };
    const stdioServer: McpServerConfig = { name: "FS", enabled: true, transport: "stdio", url: "", command: "npx", args: "" };

    expect(renderServer(httpServer).setting.settingEl.querySelectorAll(".setting-item-name").map((e) => e.textContent)).not.toContain("Bearer token");
    expect(renderServer(httpServer, unavailableStore()).setting.settingEl.querySelectorAll(".setting-item-name").map((e) => e.textContent)).not.toContain("Bearer token");
    expect(renderServer(stdioServer, memoryStore().store).setting.settingEl.querySelectorAll(".setting-item-name").map((e) => e.textContent)).not.toContain("Bearer token");
  });

  it("stores, masks, avoids setting authSecretId on failed writes, clears, and cleans up on remove", async () => {
    const { data, store } = memoryStore(true);
    const server: McpServerConfig = { name: "Docs", enabled: true, transport: "http", url: "https://example.test/mcp", command: "", args: "" };

    const first = renderServer(server, store);
    const tokenText = first.textByName.get("Bearer token")!;
    expect(tokenText.inputEl.type).toBe("password");
    expect(tokenText.inputEl.value).toBe("");
    expect(tokenText.inputEl.getAttribute("placeholder")).toBe("Stored in OS keychain (optional)");

    tokenText.simulateInput("  super-secret-token  ");
    await vi.waitFor(() => expect(first.saveSettings).toHaveBeenCalled());

    const id = server.authSecretId!;
    expect(id).toMatch(/^claude-companion-ext-mcp-[a-z0-9-]+$/);
    expect(readMcpToken(store, server)).toBe("super-secret-token");
    expect(JSON.stringify(server)).not.toContain("super-secret-token");

    // Re-render never displays the plaintext token and indicates saved state.
    const second = renderServer(server, store);
    const savedText = second.textByName.get("Bearer token")!;
    expect(savedText.inputEl.value).toBe("");
    expect(savedText.inputEl.getAttribute("placeholder")).toContain("Saved");

    // Clearing overwrites secret with "" and deletes authSecretId.
    savedText.simulateInput("   ");
    await vi.waitFor(() => expect(second.saveSettings).toHaveBeenCalled());
    expect(data.get(id)).toBe("");
    expect("authSecretId" in server).toBe(false);

    // Failed SecretStore write leaves authSecretId unset and never leaks plaintext.
    const failing = memoryStore(false);
    const failServer: McpServerConfig = { name: "Fail", enabled: true, transport: "http", url: "https://fail.test/mcp", command: "", args: "" };
    const third = renderServer(failServer, failing.store);
    const failText = third.textByName.get("Bearer token")!;
    failText.simulateInput("do-not-persist");
    await vi.waitFor(() => expect(third.saveSettings).toHaveBeenCalled());
    expect("authSecretId" in failServer).toBe(false);
    expect(JSON.stringify(failServer)).not.toContain("do-not-persist");

    // Remove button clears existing secret from SecretStorage.
    savedText.simulateInput("remove-me-token");
    const removeId = server.authSecretId!;
    const fourth = renderServer(server, store);
    const removeBtn = fourth.setting.settingEl.querySelectorAll("button").find((b) => b.textContent === "Remove")!;
    removeBtn.dispatchEvent({ type: "click" });
    await vi.waitFor(() => expect(fourth.saveSettings).toHaveBeenCalled());
    expect(data.get(removeId)).toBe("");
    expect(fourth.settings.mcpClientServers).toHaveLength(0);
  });
});
