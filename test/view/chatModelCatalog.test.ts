import { App, FakeElement, fakeDocument } from "obsidian";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS } from "../../src/types";
import { modelCatalog, selectedModelValue, ModelCatalogSource } from "../../src/view/chat/modelCatalog";
import { ModelPickerModal } from "../../src/view/ModelPickerModal";
import { reconcileModelOptions } from "../../src/view/chat/cliModelOptions";
import type { ComposerHost } from "../../src/view/chat/hosts";
import { DEVICE_MODELS } from "../../src/device/models";
import type { ModelCatalogs } from "../../src/models/catalog";
import { catalogsListing, catalogsOver, CHOSEN_MODEL, reportedCatalogs } from "../fakes/modelCatalogs";

const ids = (...models: string[]) => models.map((id) => ({ id, label: id }));
const cli = ["claude-cli", "codex-cli", "opencode-cli", "agy-cli"] as const;

describe("shared backend and model catalog", () => {
  it("folds only the implicit Ollama latest tag and keeps the selected spelling", () => {
    const settings = { ...structuredClone(DEFAULT_SETTINGS), chatBackend: "local" as const, ollamaModel: "llama3.1", openaiCompatHost: "http://model.example" };
    const groups = modelCatalog({
      settings, claudeModel: settings.model, isMobile: false,
      reported: { local: ids("llama3.1:latest", "llama3.1:8b"), custom: ids("llama3.1", "llama3.1:latest") },
    }, "picker");
    expect(groups.find(g => g.backend === "local")?.choices.map(c => c.value)).toEqual([selectedModelValue(settings, settings.model, false), "ollama:llama3.1:8b"]);
    expect(groups.find(g => g.backend === "custom")?.choices).toHaveLength(2);
  });

  it("keeps distinct providers and CLI snapshots while collapsing repeats within each list", () => {
    const settings = { ...structuredClone(DEFAULT_SETTINGS), ollamaModel: "shared", openaiCompatHost: "http://model.example", openaiCompatModel: "shared", codexModel: "shared" };
    const groups = modelCatalog({
      settings, claudeModel: CHOSEN_MODEL, isMobile: false, availableCli: [...cli],
      reported: { "codex-cli": [{ id: "shared", label: "Alpha" }, { id: " shared ", label: "Duplicate" }, { id: "snap", label: "Alpha" }, { id: "", label: "Empty" }] },
    }, "picker");
    const choices = groups.flatMap(group => group.choices);
    expect(choices.filter(c => c.value.endsWith(":shared")).map(c => c.value)).toEqual(["codex-cli:shared", "ollama:shared", "custom:shared"]);
    expect(choices.filter(c => c.value === "codex-cli:")).toHaveLength(1);
    expect(choices.find(c => c.value === "codex-cli:snap")?.label).toBe("Alpha · snap");
  });

  it("retains just one current option when the connection changes repeatedly", () => {
    const settings = structuredClone(DEFAULT_SETTINGS);
    const select = new FakeElement("select");
    const claudeModel = CHOSEN_MODEL;
    for (const backend of ["auto", "claude-cli", "claude", "auto"] as const) {
      settings.chatBackend = backend;
      const groups = modelCatalog({ settings, claudeModel, isMobile: false, availableCli: [...cli] }, "picker");
      const selected = selectedModelValue(settings, claudeModel, false);
      reconcileModelOptions(select as unknown as HTMLSelectElement, groups, selected);
      const values = select.querySelectorAll("option").map(node => node.getAttribute("value"));
      expect(new Set(values).size).toBe(values.length);
      expect(values).toContain(selected);
      expect(select.value).toBe(selected);
      expect(select.querySelector("optgroup")?.getAttribute("label")).toBe(groups[0]!.label);
    }
  });

  it("keeps the API and Auto choices on mobile with a synced desktop connection", () => {
    const settings = { ...structuredClone(DEFAULT_SETTINGS), chatBackend: "claude-cli" as const };
    const groups = modelCatalog({ settings, claudeModel: "custom:tag", isMobile: true, availableCli: [...cli] }, "picker");
    const values = groups.flatMap(group => group.choices.map(c => c.value));
    expect(values.filter(value => value.endsWith(":custom:tag"))).toEqual(["claude:custom:tag", "auto:custom:tag"]);
    expect(values.some(value => value.includes("-cli:"))).toBe(false);
  });

  it.each(["auto", "claude", "claude-cli", "codex-cli", "opencode-cli", "agy-cli", "local", "custom", "device"] as const)("keeps all configured routes reachable from %s", (chatBackend) => {
    const settings = { ...structuredClone(DEFAULT_SETTINGS), chatBackend, openaiCompatHost: "http://model.example/v1", openaiCompatModel: "my/endpoint", claudeCodeModel: "code-model", codexModel: "my-codex", opencodeModel: "provider/custom", ollamaModel: "my-ollama" };
    const groups = modelCatalog({ settings, claudeModel: "custom-claude", isMobile: false, availableCli: [...cli], reported: { device: reportedCatalogs().device.models() } });
    expect(groups.map(group => group.backend)).toEqual(["auto", "claude", ...cli, "local", "custom", "device"]);
    const values = groups.flatMap(group => group.choices.map(choice => choice.value));
    expect(values).toContain(selectedModelValue(settings, "custom-claude", false));
    expect(values).toContain("codex-cli:my-codex");
    expect(values).toContain("opencode-cli:provider/custom");
    expect(values).toContain("custom:my/endpoint");
    expect(values).toContain("claude-cli:code-model");
  });

  it("merges detected values with configured models without duplicates", () => {
    const settings = { ...structuredClone(DEFAULT_SETTINGS), codexModel: "configured", openaiCompatHost: "http://model.example/v1", openaiCompatModel: "configured-endpoint" };
    const groups = modelCatalog({ settings, claudeModel: CHOSEN_MODEL, isMobile: false, availableCli: [...cli], reported: { "codex-cli": [{ id: "detected", label: "Detected model" }], custom: ids("detected-endpoint", "detected-endpoint") } });
    expect(groups.find(group => group.backend === "codex-cli")?.choices.map(choice => choice.value)).toEqual(["codex-cli:", "codex-cli:detected", "codex-cli:configured"]);
    expect(groups.find(group => group.backend === "custom")?.choices.map(choice => choice.value)).toEqual(["custom:configured-endpoint", "custom:detected-endpoint"]);
  });

  it("retains a configured custom Claude model after choosing another model for this chat", () => {
    const settings = { ...structuredClone(DEFAULT_SETTINGS), model: "custom", customModel: "gateway/custom-claude" };
    const groups = modelCatalog({ settings, claudeModel: CHOSEN_MODEL, isMobile: false });
    expect(groups.find(group => group.backend === "auto")?.choices.map(choice => choice.value)).toContain("auto:gateway/custom-claude");
  });

  it("lists on each Claude route only what its own connection reports, and prompts while no model is chosen", () => {
    const settings = { ...structuredClone(DEFAULT_SETTINGS), chatBackend: "claude-cli" as const };
    const input = { settings, claudeModel: "", isMobile: false, reported: { claude: [{ id: "api-model", label: "API model" }], "claude-cli": [{ id: "code-model", label: "Code model" }] } };
    const groups = modelCatalog(input);
    expect(groups.slice(0, 3).map(group => group.choices.map(choice => choice.value))).toEqual([["auto:api-model"], ["claude:api-model"], ["claude-cli:code-model"]]);
    const picker = modelCatalog(input, "picker");
    expect(picker[1]).toEqual({ backend: "claude-routes", label: "Chat through", choices: [{ value: "auto:", label: "Auto" }, { value: "claude:", label: "Claude API" }] });

    const select = new FakeElement("select");
    reconcileModelOptions(select as unknown as HTMLSelectElement, picker, selectedModelValue(settings, "", false));
    const prompts = () => select.querySelectorAll("option").filter(option => option.textContent === "Choose a model…");
    expect(prompts().map(option => option.getAttribute("value"))).toEqual(["claude-cli:"]);
    reconcileModelOptions(select as unknown as HTMLSelectElement, picker, "claude-cli:code-model");
    expect(prompts()).toHaveLength(0);
  });

  it("links back to the configured API model from a Claude Code variant", () => {
    const settings = { ...structuredClone(DEFAULT_SETTINGS), chatBackend: "claude-cli" as const, model: "api-model", claudeCodeModel: "opus[1m]" };
    const groups = modelCatalog({ settings, claudeModel: "api-model", isMobile: false }, "picker");
    expect(selectedModelValue(settings, "api-model", false)).toBe("claude-cli:opus[1m]");
    expect(groups[0]?.choices.map(c => c.value)).toEqual(["claude-cli:opus[1m]"]);
    expect(groups[1]?.choices.map(c => c.value)).toEqual(["auto:api-model", "claude:api-model"]);
    expect(selectedModelValue(settings, "api-model", true)).toBe("claude:api-model");
  });

  it("prompts for a model on Ollama until one is chosen", () => {
    const settings = { ...structuredClone(DEFAULT_SETTINGS), chatBackend: "local" as const };
    const picker = modelCatalog({ settings, claudeModel: "", isMobile: false, reported: { local: ids("served:4b") } }, "picker");
    const select = new FakeElement("select");
    reconcileModelOptions(select as unknown as HTMLSelectElement, picker, selectedModelValue(settings, "", false));
    expect(select.querySelectorAll("option").find(option => option.textContent === "Choose a model…")?.getAttribute("value")).toBe("ollama:");
    expect(picker.find(group => group.backend === "local")?.choices).toEqual([{ value: "ollama:served:4b", label: "served:4b" }]);
  });

  it("lists the on-device models its catalog reports", async () => {
    const settings = structuredClone(DEFAULT_SETTINGS);
    const device = (catalogs: ModelCatalogs) => new ModelCatalogSource({ settings, router: () => ({}), modelCatalogs: () => catalogs } as unknown as ComposerHost, () => "", true).snapshot().find(group => group.backend === "device")?.choices;
    const built = catalogsOver({ settings, router: () => ({}) });
    expect(device(built)).toEqual(DEVICE_MODELS.map(({ id, name }) => ({ value: `device:${id}`, label: name })));
    expect(built.device.setupChoices()).toEqual(DEVICE_MODELS.map(({ id, label }) => ({ id, label })));
    expect(device(await catalogsListing({ device: [{ id: "other", label: "Other" }] }))).toEqual([{ value: "device:other", label: "Other" }]);
  });

  it("omits desktop-only routes on mobile without rewriting the synced setting", () => {
    const settings = { ...structuredClone(DEFAULT_SETTINGS), chatBackend: "codex-cli" as const };
    const groups = modelCatalog({ settings, claudeModel: CHOSEN_MODEL, isMobile: true, availableCli: [...cli] });
    expect(groups.some(group => group.backend.endsWith("-cli"))).toBe(false);
    expect(selectedModelValue(settings, CHOSEN_MODEL, true)).toBe(`claude:${CHOSEN_MODEL}`);
    expect(settings.chatBackend).toBe("codex-cli");
  });

  it("keeps the native selector and current route while asynchronous catalogs arrive", () => {
    const settings = { ...structuredClone(DEFAULT_SETTINGS), chatBackend: "codex-cli" as const, codexModel: "configured" };
    const select = new FakeElement("select") as unknown as HTMLSelectElement;
    const first = modelCatalog({ settings, claudeModel: CHOSEN_MODEL, isMobile: false, availableCli: [...cli] });
    reconcileModelOptions(select, first, "codex-cli:configured");
    const option = (select as unknown as FakeElement).querySelectorAll("option").find(node => node.getAttribute("value") === "codex-cli:configured")!;
    (select as unknown as FakeElement).focus();
    reconcileModelOptions(select, modelCatalog({ settings, claudeModel: CHOSEN_MODEL, isMobile: false, availableCli: [...cli], reported: { "codex-cli": [{ id: "new", label: "New model" }] } }), "codex-cli:configured");
    expect(select.value).toBe("codex-cli:configured");
    expect((select as unknown as FakeElement).querySelectorAll("option")).toContain(option);
    expect(fakeDocument.activeElement).toBe(select);
  });

  it("does not publish discovery results after the consumer closes", async () => {
    let finish!: (models: { id: string; label: string }[]) => void;
    const base = { settings: structuredClone(DEFAULT_SETTINGS), router: () => ({ codexCli: { available: () => true, listModels: () => new Promise(resolve => { finish = resolve; }) } }) };
    const catalogs = catalogsOver(base);
    const plugin = { ...base, modelCatalogs: () => catalogs } as unknown as ComposerHost;
    const source = new ModelCatalogSource(plugin, () => CHOSEN_MODEL, false);
    const update = vi.fn();
    const done = source.refresh(update);
    source.dispose();
    finish([{ id: "late", label: "Late model" }]);
    await done;
    expect(update).not.toHaveBeenCalled();
  });

  it("keeps the focused picker row during discovery and guards closed dialogs", () => {
    const settings = structuredClone(DEFAULT_SETTINGS);
    const source = new ModelCatalogSource({ settings, modelCatalogs: reportedCatalogs, router: () => ({}) } as unknown as ComposerHost, () => CHOSEN_MODEL, false);
    const modal = new ModelPickerModal(new App(), source, vi.fn(), vi.fn());
    modal.open();
    const content = modal.contentEl as unknown as FakeElement;
    const current = content.querySelectorAll("button").find(node => node.getAttribute("data-model-value") === `auto:${CHOSEN_MODEL}`)!;
    expect(current).toBeTruthy();
    current.focus();
    modal.renderCatalog(source.snapshot());
    expect(content.querySelectorAll("button")).toContain(current);
    expect(fakeDocument.activeElement).toBe(current);
    modal.close();
    modal.renderCatalog(source.snapshot());
    expect(content.children).toHaveLength(0);
  });

  it("moves reused rows between model and shortcut groups during discovery", async () => {
    let finish!: (models: string[]) => void;
    const settings = structuredClone(DEFAULT_SETTINGS);
    settings.chatBackend = "auto";
    const base = { settings, router: () => ({ ollama: { listModels: () => new Promise(resolve => { finish = resolve; }) } }) };
    const catalogs = catalogsOver(base);
    const host = { ...base, modelCatalogs: () => catalogs } as unknown as ComposerHost;
    const model = CHOSEN_MODEL;
    const source = new ModelCatalogSource(host, () => model, false);
    const modal = new ModelPickerModal(new App(), source, vi.fn(), vi.fn());
    modal.open();
    try {
      const content = modal.contentEl as unknown as FakeElement;
      const row = (route: string) => content.querySelectorAll("button").find(node => node.getAttribute("data-model-value") === `${route}:${model}`)!;
      const auto = row("auto");
      const api = row("claude");
      expect(auto.closest("section")?.getAttribute("data-backend")).toBe("claude");
      expect(api.closest("section")?.getAttribute("data-backend")).toBe("claude-routes");
      api.focus();

      settings.chatBackend = "claude";
      finish(["discovered"]);

      await vi.waitFor(() => expect(content.querySelectorAll("button").some(node => node.getAttribute("data-model-value") === "ollama:discovered")).toBe(true));
      expect(row("auto")).toBe(auto);
      expect(row("claude")).toBe(api);
      expect(auto.closest("section")?.getAttribute("data-backend")).toBe("claude-routes");
      expect(api.closest("section")?.getAttribute("data-backend")).toBe("claude");
      expect(api.getAttribute("aria-pressed")).toBe("true");
      expect(fakeDocument.activeElement).toBe(api);
    } finally {
      modal.close();
    }
  });

  it("lets keyboard search select a backend without losing the route", () => {
    const settings = structuredClone(DEFAULT_SETTINGS);
    const source = new ModelCatalogSource({ settings, modelCatalogs: reportedCatalogs, router: () => ({ codexCli: { available: () => true, listModels: async () => [] } }) } as unknown as ComposerHost, () => CHOSEN_MODEL, false);
    const choose = vi.fn();
    const modal = new ModelPickerModal(new App(), source, choose, vi.fn());
    modal.open();
    const search = (modal.contentEl as unknown as FakeElement).querySelector("input")!;
    search.value = "Codex";
    search.dispatchEvent({ type: "input" });
    search.dispatchEvent({ type: "keydown", key: "Enter", preventDefault() {} });
    expect(choose).toHaveBeenCalledWith("codex-cli:");
  });
});
