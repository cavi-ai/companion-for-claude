import { modelLabel, resolveModelId } from "../../claude/models";
import { distinctModels, mergeDetectedModels, ollamaKey } from "../../providers/localModels";
import { chatBackendForRuntime } from "../../providers/runtimeBackend";
import type { CliBackendId } from "../../providers/router";
import type { PluginSettings } from "../../types";
import type { CatalogBackend, ListedModel, ModelCatalogs } from "../../models/catalog";
import { cliModelChoices } from "../cliModelChoices";
import type { ComposerHost } from "./hosts";
import { cliEntries } from "./cliEntries";

export interface ModelChoice { value: string; label: string }
export interface ModelChoiceGroup { backend: PluginSettings["chatBackend"] | "claude-routes"; label: string; choices: ModelChoice[] }
export type ReportedModels = Partial<Record<CatalogBackend, ListedModel[]>>;

export const CHOOSE_MODEL = "Choose a model";

export const MODEL_BACKEND_LABELS: Record<PluginSettings["chatBackend"], string> = {
  auto: "Auto", claude: "Claude API", "claude-cli": "Claude Code", "codex-cli": "Codex", "opencode-cli": "OpenCode", "agy-cli": "Antigravity", "acp-cli": "ACP agent",
  local: "Ollama", custom: "Endpoint", device: "On-device GPU",
};

export function selectedModelValue(settings: PluginSettings, claudeModel: string, isMobile: boolean): string {
  const backend = chatBackendForRuntime(settings.chatBackend, isMobile);
  switch (backend) {
    case "claude-cli": return `claude-cli:${settings.claudeCodeModel.trim()}`;
    case "codex-cli": return `codex-cli:${settings.codexModel.trim()}`;
    case "opencode-cli": return `opencode-cli:${settings.opencodeModel.trim()}`;
    case "agy-cli": return `agy-cli:${settings.agyModel.trim()}`;
    case "acp-cli": return `acp-cli:${settings.acpModel.trim()}`;
    case "device": return `device:${settings.deviceChatModel}`;
    case "local": return `ollama:${settings.ollamaModel.trim()}`;
    case "custom": return `custom:${settings.openaiCompatModel.trim()}`;
    default: return `${backend}:${claudeModel.trim() || resolveModelId(settings.model, settings.customModel)}`;
  }
}

/** One route-explicit catalog for both the header picker and composer select. */
export function modelCatalog(input: {
  settings: PluginSettings; claudeModel: string; isMobile: boolean;
  availableCli?: CliBackendId[]; reported?: ReportedModels;
}, layout: "routes" | "picker" = "routes"): ModelChoiceGroup[] {
  const { settings, isMobile } = input;
  const reported = (backend: CatalogBackend): ListedModel[] => input.reported?.[backend] ?? [];
  const configured = resolveModelId(settings.model, settings.customModel);
  const claudeModel = input.claudeModel.trim() || configured;
  const codeModel = settings.claudeCodeModel.trim();
  const modelFor = (backend: "auto" | "claude" | "claude-cli"): string => backend === "claude-cli" ? codeModel : claudeModel;
  const claudeList = (backend: "auto" | "claude" | "claude-cli"): ListedModel[] => {
    const models = reported(backend === "claude-cli" ? "claude-cli" : "claude");
    const selected = backend === "claude-cli" ? [codeModel] : [configured, claudeModel];
    return distinctModels([...models, ...selected.map(id => ({ id, label: modelLabel(id, models) }))]);
  };
  const group = (backend: PluginSettings["chatBackend"], choices: ModelChoice[]): ModelChoiceGroup => ({ backend, label: MODEL_BACKEND_LABELS[backend], choices });
  const available = (id: CliBackendId) => !isMobile && (input.availableCli?.includes(id) || settings.chatBackend === id);
  const routes: Array<"auto" | "claude" | "claude-cli"> = ["auto", "claude"];
  if (available("claude-cli")) routes.push("claude-cli");
  const claudeGroup = (backend: typeof routes[number]) => group(backend, claudeList(backend).map(({ id, label }) => ({ value: `${backend}:${id}`, label })));
  // Both pickers list each Claude model on the active connection once.
  const primary = routes.find(id => id === settings.chatBackend) ?? "claude";
  const shortcuts = routes.filter(id => id !== primary);
  const currentModel = modelFor(primary);
  const sharedModel = currentModel !== "" && shortcuts.every(id => modelFor(id) === currentModel);
  const groups: ModelChoiceGroup[] = layout === "routes" ? routes.map(claudeGroup) : [
    { ...claudeGroup(primary), backend: "claude", label: primary === "auto" ? "Claude · Auto" : MODEL_BACKEND_LABELS[primary] },
    {
      backend: "claude-routes", label: sharedModel ? `Use ${modelLabel(currentModel, claudeList(primary))} via` : "Chat through",
      choices: shortcuts.map(id => ({ value: `${id}:${modelFor(id)}`, label: MODEL_BACKEND_LABELS[id] })),
    },
  ];
  if (!isMobile) {
    for (const backend of ["codex-cli", "opencode-cli", "agy-cli", "acp-cli"] as const) {
      if (!available(backend)) continue;
      const configuredFor = backend === "codex-cli" ? settings.codexModel : backend === "agy-cli" ? settings.agyModel : backend === "acp-cli" ? settings.acpModel : settings.opencodeModel;
      groups.push(group(backend, cliModelChoices(
        reported(backend),
        configuredFor,
        MODEL_BACKEND_LABELS[backend],
      ).map(model => ({ value: `${backend}:${model.id}`, label: model.label }))));
    }
  }
  const local = mergeDetectedModels(reported("local").map(({ id }) => id), settings.ollamaModel, ollamaKey);
  if (local.length) groups.push(group("local", local.map(id => ({ value: `ollama:${id}`, label: id }))));
  if (settings.openaiCompatHost.trim() || settings.chatBackend === "custom") {
    const endpoint = mergeDetectedModels(reported("custom").map(({ id }) => id), settings.openaiCompatModel);
    if (endpoint.length) groups.push(group("custom", endpoint.map(id => ({ value: `custom:${id}`, label: id }))));
  }
  groups.push(group("device", reported("device").map(({ id, label }) => ({ value: `device:${id}`, label }))));
  return groups;
}

/** The catalog behind the Claude models of the active chat route. */
export function activeClaudeCatalog(catalogs: ModelCatalogs, backend: PluginSettings["chatBackend"], isMobile: boolean): ModelCatalogs["claude"] {
  return catalogs[chatBackendForRuntime(backend, isMobile) === "claude-cli" ? "claude-cli" : "claude"];
}

/** A picker's view of the catalogs, with an explicit consumer lifetime and live selection snapshot. */
export class ModelCatalogSource {
  private disposed = false;
  private generation = 0;

  constructor(
    private plugin: Pick<ComposerHost, "modelCatalogs" | "router" | "settings">,
    private claudeModel: () => string,
    private isMobile: boolean,
  ) {}

  selected(): string { return selectedModelValue(this.plugin.settings, this.claudeModel(), this.isMobile); }

  snapshot(): ModelChoiceGroup[] {
    const availableCli = this.isMobile ? [] : cliEntries(this.plugin.router()).filter(({ provider }) => provider.available?.()).map(({ backend }) => backend.id);
    const reported = Object.fromEntries(Object.entries(this.plugin.modelCatalogs()).map(([backend, catalog]) => [backend, catalog.models()])) as ReportedModels;
    return modelCatalog({ settings: this.plugin.settings, claudeModel: this.claudeModel(), isMobile: this.isMobile, availableCli, reported }, "picker");
  }

  async refresh(update: (groups: ModelChoiceGroup[]) => void, failed?: () => void): Promise<void> {
    const generation = ++this.generation;
    await Promise.all(Object.values(this.plugin.modelCatalogs()).map(async (catalog) => {
      await catalog.refresh();
      if (this.disposed || generation !== this.generation) return;
      update(this.snapshot());
      if (catalog.unavailable()) failed?.();
    }));
  }

  dispose(): void { this.disposed = true; ++this.generation; }
}
