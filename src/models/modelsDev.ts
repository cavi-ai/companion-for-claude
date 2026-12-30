// Price source over the models.dev catalog format: `<provider>.models[<model id>].cost`, in USD per million tokens.
// A cost lists context tiers under `tiers`, or a single one as `context_over_200k`; `tiers` names the exact sizes.

import { readPrice, type PriceSource, type ProviderPrices } from "./prices";

export const MODELS_DEV_URL = "https://models.dev/api.json";

export interface ModelsDevDeps {
  /** The catalog address; blank turns price lookups off. */
  url(): string;
  get(url: string): Promise<unknown>;
}

const record = (value: unknown): Record<string, unknown> => (typeof value === "object" && value !== null ? value as Record<string, unknown> : {});
const own = (value: unknown, key: string): Record<string, unknown> => (Object.hasOwn(record(value), key) ? record(record(value)[key]) : {});

const rates = (cost: Record<string, unknown>) => ({ input: cost.input, output: cost.output, cacheRead: cost.cache_read, cacheWrite: cost.cache_write });

function readTiers(cost: Record<string, unknown>): unknown {
  if (cost.tiers === undefined) return cost.context_over_200k === undefined ? undefined : [{ above: 200_000, ...rates(own(cost, "context_over_200k")) }];
  if (!Array.isArray(cost.tiers)) return cost.tiers;
  return cost.tiers.map((entry: unknown) => {
    const { type, size } = own(entry, "tier");
    return { ...rates(record(entry)), above: type === "context" ? size : undefined };
  });
}

export function parseModelsDevPrices(json: unknown, provider: string): ProviderPrices {
  const prices: ProviderPrices = {};
  for (const [id, model] of Object.entries(own(own(json, provider), "models"))) {
    const cost = own(model, "cost");
    const price = readPrice({ ...rates(cost), tiers: readTiers(cost) });
    if (price) prices[id] = price;
  }
  return prices;
}

export function modelsDevPrices(deps: ModelsDevDeps): PriceSource {
  const url = (): string => deps.url().trim();
  return {
    identity: () => url() || null,
    prices: async (provider) => parseModelsDevPrices(await deps.get(url()), provider),
  };
}
