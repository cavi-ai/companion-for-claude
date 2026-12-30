// Builds the model catalogs and the price catalog over the plugin's providers and device storage.

import { Platform, requestUrl } from "obsidian";
import type ClaudeCompanionPlugin from "../main";
import { DEVICE_MODELS } from "../device/models";
import { newestFirst, parseModelList, undatedModelId } from "../claude/modelList";
import { ModelCatalog, type ModelCatalogs, type ModelInfo } from "../models/catalog";
import { modelsDevPrices } from "../models/modelsDev";
import { PriceCatalog } from "../models/prices";
import type { CliProvider } from "../providers/cliProvider";
import { ollamaModelSource } from "../providers/ollamaModels";
import type { CliBackendId } from "../providers/router";
import { chatBackendForRuntime } from "../providers/runtimeBackend";

export type ModelsHost = Pick<ClaudeCompanionPlugin, "app" | "router" | "settings">;

const STORE_KEY = "companion-model-catalog";
const PRICE_STORE_KEY = "companion-model-prices";

function deviceStore(app: ModelsHost["app"], key: string): { load(): unknown; save(value: unknown): void } {
  return {
    load: () => app.loadLocalStorage(key) as unknown,
    save: (value) => app.saveLocalStorage(key, value),
  };
}

const claudeCodeAnswers = (host: ModelsHost): boolean => chatBackendForRuntime(host.settings.chatBackend, Platform.isMobile) === "claude-cli";

/** The shared Models API list. The chat picker uses the CLI catalog when Claude Code answers chat. */
function buildClaudeModels(host: ModelsHost): ModelCatalog {
  return new ModelCatalog({
    source: {
      identity: () => host.router().anthropic.modelsIdentity(),
      canDiscover: () => !claudeCodeAnswers(host),
      scope: () => host.router().anthropic.modelsScope(),
      list: async () => newestFirst(parseModelList(await host.router().anthropic.listModels())),
      canonicalId: undatedModelId,
    },
    store: deviceStore(host.app, STORE_KEY),
  });
}

/** The models an installed command offers its signed-in account. */
function buildCliModels(id: CliBackendId, cli: () => CliProvider | undefined, canDiscover = (): boolean => !Platform.isMobile): ModelCatalog {
  return new ModelCatalog({
    source: { live: true, identity: () => (cli()?.available?.() ? id : null), canDiscover, scope: () => id, list: () => cli()!.listModels() },
  });
}

const named = (ids: string[]): ModelInfo[] => ids.map((id) => ({ id, label: id }));

/** The models the on-device engine can run. */
export function buildDeviceModels(): ModelCatalog {
  const known = (): ModelInfo[] => DEVICE_MODELS.map(({ id, name, label }) => ({ id, label: name, setupLabel: label }));
  return new ModelCatalog({ source: { live: true, identity: () => "device", scope: () => "device", known, list: async () => known() } });
}

export function buildModelCatalogs(host: ModelsHost): ModelCatalogs {
  const router = () => host.router();
  const endpoint = (): string => host.settings.openaiCompatHost.trim();
  const acpScope = (): string | null => router().acpCli?.backend?.protocol?.sessionScope ?? null;
  return {
    claude: buildClaudeModels(host),
    "claude-cli": buildCliModels("claude-cli", () => router().claudeCli, () => claudeCodeAnswers(host)),
    "codex-cli": buildCliModels("codex-cli", () => router().codexCli),
    "opencode-cli": buildCliModels("opencode-cli", () => router().opencodeCli),
    "agy-cli": buildCliModels("agy-cli", () => router().agyCli),
    "acp-cli": new ModelCatalog({
      source: {
        live: true,
        identity: () => router().acpCli?.available() ? acpScope() : null,
        canDiscover: () => !Platform.isMobile,
        scope: acpScope,
        list: () => router().acpCli.listModels(),
      },
    }),
    local: new ModelCatalog({
      source: ollamaModelSource(() => host.settings.ollamaHost, () => router().ollama.listModels()),
      store: deviceStore(host.app, `${STORE_KEY}-local`),
    }),
    custom: new ModelCatalog({
      source: {
        live: true,
        identity: () => (endpoint() ? `custom|${endpoint()}|${host.settings.openaiCompatKey}` : null),
        scope: () => (endpoint() ? `custom|${endpoint()}` : null),
        list: async () => named(await router().openaiCompat.listModels()),
      },
      store: deviceStore(host.app, `${STORE_KEY}-custom`),
    }),
    device: buildDeviceModels(),
  };
}

export function buildModelPrices(host: Pick<ModelsHost, "app" | "settings">): PriceCatalog {
  return new PriceCatalog({
    source: modelsDevPrices({
      url: () => host.settings.priceCatalogUrl,
      get: async (url) => (await requestUrl({ url, method: "GET" })).json as unknown,
    }),
    canonicalId: undatedModelId,
    store: deviceStore(host.app, PRICE_STORE_KEY),
  });
}
