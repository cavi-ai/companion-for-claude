import { describe, expect, it } from "vitest";
import { App, FakeElement, openSettingTab } from "./fakes/obsidian";
import { resolveSettings } from "../src/settingsLoad";
import { DEFAULT_SETTINGS } from "../src/types";
import { ClaudeCompanionSettingTab } from "../src/settings";
import { unavailableStore } from "../src/secrets/store";
import type ClaudeCompanionPlugin from "../src/main";
import { fakeSemantic } from "./fakes/semantic";
import { noPrices, reportedCatalogs } from "./fakes/modelCatalogs";

describe("resolveSettings", () => {
  it("starts with no model chosen and keeps a stored choice", () => {
    expect(resolveSettings(null).model).toBe("");
    expect(resolveSettings({ settings: { model: "claude-opus-4-8" } }).model).toBe("claude-opus-4-8");
  });

  it("reads the settings object and nothing beside it", () => {
    expect(resolveSettings({ utilityBackend: "ollama", ollamaModel: "mistral" } as never)).toEqual(DEFAULT_SETTINGS);
  });

  it("asks for automatic enrichment approval if its utility backend was never saved", () => {
    const settings = { sourceCaptureConsent: "allow", sourceEnrichOnCreate: true } as const;
    expect(resolveSettings({ settings }).sourceCaptureConsent).toBe("ask");
    expect(resolveSettings({ settings: { ...settings, utilityBackend: "ollama" } }).sourceCaptureConsent).toBe("allow");
    expect(resolveSettings({ settings: { ...settings, utilityBackend: "claude" } }).sourceCaptureConsent).toBe("allow");
    expect(resolveSettings({ settings: { ...settings, sourceCaptureConsent: "deny" } }).sourceCaptureConsent).toBe("deny");
  });

  it("takes every value from its own key", () => {
    const s = resolveSettings({ settings: { semanticEnabled: true, context: { activeNote: false } } as never });
    expect(s.semanticEnabled).toBe(true);
    expect(s.embeddingEngine).toBe(DEFAULT_SETTINGS.embeddingEngine);
    expect(s.context).toEqual({ ...DEFAULT_SETTINGS.context, activeNote: false });
  });

  it("reads a credential data.json still holds", () => {
    expect(resolveSettings({ settings: { apiKey: "SENTINEL" } }).apiKey).toBe("SENTINEL");
  });

  it("an install without the classifier keys loads the defaults", () => {
    const s = resolveSettings({ settings: { model: "x" } });
    expect(s.classifierBackend).toBe("utility");
    expect(s.classifierModel).toBe("");
  });

  it("still reads enrichmentDiagnostics from stored data", () => {
    expect(resolveSettings({ settings: { enrichmentDiagnostics: true } }).enrichmentDiagnostics).toBe(true);
  });

  it("keeps a customized system prompt verbatim", () => {
    expect(resolveSettings({ settings: { systemPrompt: "My own prompt." } }).systemPrompt).toBe("My own prompt.");
  });

  it("renders the full settings tab against resolved settings", async () => {
    (globalThis as Record<string, unknown>).activeDocument = {
      createDocumentFragment: () => new FakeElement("fragment"),
    };
    const plugin = {
      settings: { ...resolveSettings({ settings: { embeddingEngine: "ollama", utilityBackend: "ollama" } }), settingsShowAdvanced: true },
      saveSettings: async () => {},
      onSettingsChanged: () => () => {},
      secrets: () => unavailableStore(),
      modelCatalogs: reportedCatalogs, modelPrices: noPrices,
      router: () => ({
      chatProvider: () => ({ provider: { id: "anthropic", label: "Claude (Anthropic API)" }, model: "claude-test" }), providerLabel: () => "Claude API", 
        anthropic: { hasCredentials: () => true },
        ollama: { listModels: async () => [], capabilities: async () => [], test: async () => ({ ok: true, detail: "" }) },
        openaiCompat: { test: async () => ({ ok: true, detail: "" }) },
        claudeCli: { probe: () => null, hasCredentials: () => false, test: async () => ({ ok: false, detail: "" }), refresh: async () => ({ ok: false, detail: "" }) },
        codexCli: { probe: () => null, hasCredentials: () => false, test: async () => ({ ok: false, detail: "" }), refresh: async () => ({ ok: false, detail: "" }) },
        opencodeCli: { probe: () => null, hasCredentials: () => false, test: async () => ({ ok: false, detail: "" }), refresh: async () => ({ ok: false, detail: "" }) },
      }),
      externalMcp: () => ({ errorFor: () => null, test: async () => ({ ok: true }) }),
      mcpRunning: () => false,
      semantic: () => fakeSemantic({
        builtinModelCached: async () => false,
        builtinEmbedder: () => ({ backend: () => null, download: async () => {} }),
      }),
      ontology: () => undefined,
      clipperSetup: () => ({ templatesStale: () => false }),
      publishing: () => ({ publishedItems: () => [] }),
      refreshViews: () => {},
      onboarding: () => ({ loadOntologyOnStart: async () => {} }),
    } as unknown as ClaudeCompanionPlugin;
    const tab = new ClaudeCompanionSettingTab(new App() as never, plugin);
    expect(() => openSettingTab(tab)).not.toThrow();
    await new Promise((r) => setTimeout(r, 0));
    const container = tab.containerEl as unknown as FakeElement;
    expect(container.querySelectorAll(".setting-item-name").map((element) => element.textContent)).toContain("Chat backend");
  });
});
