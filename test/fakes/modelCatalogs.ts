import { ModelCatalog, type CatalogBackend, type ListedModel, type ModelCatalogs } from "../../src/models/catalog";
import { buildDeviceModels, buildModelCatalogs, type ModelsHost } from "../../src/composition/models";
import { PriceCatalog, type ProviderPrices } from "../../src/models/prices";
import { MODELS_API_RESPONSE, catalogOver } from "./modelsApi";

/** A model MODELS_API_RESPONSE reports, for tests whose user has already chosen one. */
export const CHOSEN_MODEL = "claude-sonnet-5-5";

const BACKENDS: CatalogBackend[] = ["claude", "claude-cli", "codex-cli", "opencode-cli", "agy-cli", "acp-cli", "local", "custom", "device"];

/** Catalogs that hold these picker lists, as after their first answer. */
export async function catalogsListing(reported: Partial<Record<CatalogBackend, ListedModel[]>>): Promise<ModelCatalogs> {
  const listing = (models: ListedModel[]): ModelCatalog => new ModelCatalog({ source: { live: true, identity: () => "account", scope: () => "test", list: async () => models } });
  const catalogs = Object.fromEntries(BACKENDS.map((backend) => [backend, listing(reported[backend] ?? [])])) as ModelCatalogs;
  if (!reported.device) catalogs.device = buildDeviceModels();
  await Promise.all(Object.values(catalogs).map((catalog) => catalog.refresh()));
  return catalogs;
}

/** A price catalog that has already answered with these Anthropic prices; none by default. */
export async function pricesListing(prices: ProviderPrices = {}): Promise<PriceCatalog> {
  const catalog = new PriceCatalog({ source: { identity: () => "test", prices: async () => prices } });
  await catalog.refresh("anthropic");
  return catalog;
}

const claude = catalogOver(() => "account", async () => MODELS_API_RESPONSE);
await claude.refresh();
const catalogs: ModelCatalogs = { ...await catalogsListing({ "claude-cli": claude.models() }), claude };
const prices = await pricesListing();

/** A plugin `modelCatalogs()` accessor whose Claude routes both offer MODELS_API_RESPONSE. */
export const reportedCatalogs = (): ModelCatalogs => catalogs;

/** The catalogs a plugin builds over this router, with the Claude routes already answered. */
export function catalogsOver(host: { settings: unknown; router: () => unknown }): ModelCatalogs {
  const built = buildModelCatalogs({ app: { loadLocalStorage: () => null, saveLocalStorage: () => undefined }, ...host } as unknown as ModelsHost);
  return { ...built, claude: catalogs.claude, "claude-cli": catalogs["claude-cli"] };
}

/** A plugin `modelPrices()` accessor that lists no price. */
export const noPrices = (): PriceCatalog => prices;
