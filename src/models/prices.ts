// Provider-neutral model prices. A price source reports what a provider charges per model; a model it does not list has no price.

import { withinRequestLimit } from "./requestLimit";

/** USD per million tokens. */
export interface PriceRates {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
}

/** Rates for a request whose input exceeds `above` tokens. */
export interface PriceTier extends PriceRates {
  above: number;
}

export interface ModelPrice extends PriceRates {
  tiers?: PriceTier[];
}

export type ProviderPrices = Record<string, ModelPrice>;

export interface PriceSource {
  /** Names the price list in use; null turns price lookups off. */
  identity(): string | null;
  /** Prices of one provider's models by model id. */
  prices(provider: string): Promise<ProviderPrices>;
}

export interface PriceSnapshot {
  source: string;
  provider: string;
  askedAt: number;
  /** Whether that lookup returned prices for the provider. */
  answered: boolean;
  prices: ProviderPrices;
}

export interface PriceStore {
  load(): unknown;
  save(snapshot: PriceSnapshot): void;
}

export interface PriceCatalogDeps {
  source: PriceSource;
  /** Maps the ids a provider accepts for one model to a single id. */
  canonicalId?(modelId: string): string;
  store?: PriceStore;
}

const ASK_AGAIN_AFTER_MS = 24 * 60 * 60_000;
const RETRY_AFTER_MS = 10 * 60_000;

/** One provider's prices, kept on this device: asked for again a day after an answer, ten minutes after a lookup without one. */
export class PriceCatalog {
  private snapshot: PriceSnapshot | null;
  private inflight: { key: string; promise: Promise<boolean> } | null = null;

  constructor(private deps: PriceCatalogDeps) {
    this.snapshot = readSnapshot(deps.store?.load());
  }

  price(provider: string, modelId: string): ModelPrice | null {
    const held = this.held(provider);
    if (!held) return null;
    const id = modelId.trim();
    const listed = [id, this.deps.canonicalId?.(id) ?? id].find((key) => Object.hasOwn(held.prices, key));
    return listed === undefined ? null : held.prices[listed]!;
  }

  /** Resolves true when the provider's prices changed. */
  refresh(provider: string): Promise<boolean> {
    const source = this.deps.source.identity();
    if (source === null) return Promise.resolve(false);
    const held = this.held(provider);
    const age = Date.now() - (held?.askedAt ?? -Infinity);
    if (age >= 0 && age < (held?.answered ? ASK_AGAIN_AFTER_MS : RETRY_AFTER_MS)) return Promise.resolve(false);
    const key = JSON.stringify([source, provider]);
    if (this.inflight?.key === key) return this.inflight.promise;
    const promise = this.load(source, provider).finally(() => { if (this.inflight?.key === key) this.inflight = null; });
    this.inflight = { key, promise };
    return promise;
  }

  private held(provider: string): PriceSnapshot | null {
    const { snapshot } = this;
    return snapshot && snapshot.provider === provider && snapshot.source === this.deps.source.identity() ? snapshot : null;
  }

  private async load(source: string, provider: string): Promise<boolean> {
    const before = this.held(provider)?.prices ?? {};
    const listed = await withinRequestLimit(this.deps.source.prices(provider)).catch((error: unknown): ProviderPrices => {
      console.debug("Claude Companion: price lookup failed", error);
      return {};
    });
    if (this.deps.source.identity() !== source) return false;
    const answered = Object.keys(listed).length > 0;
    const prices = answered ? listed : before;
    this.snapshot = { source, provider, askedAt: Date.now(), answered, prices };
    this.deps.store?.save(this.snapshot);
    return JSON.stringify(prices) !== JSON.stringify(before);
  }
}

const rate = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;

type Unread<T> = { [K in keyof T]?: unknown };

/** Rates need an input and an output price; a cache rate that is not reported stays absent. */
function readRates({ input, output, cacheRead, cacheWrite }: Unread<PriceRates>): PriceRates | null {
  if (!rate(input) || !rate(output)) return null;
  return { input, output, ...(rate(cacheRead) ? { cacheRead } : {}), ...(rate(cacheWrite) ? { cacheWrite } : {}) };
}

/** A price with a tier that cannot be read is no price. */
export function readPrice(raw: Unread<ModelPrice>): ModelPrice | null {
  const base = readRates(raw);
  if (!base || raw.tiers === undefined) return base;
  if (!Array.isArray(raw.tiers)) return null;
  const tiers: PriceTier[] = [];
  for (const entry of raw.tiers as unknown[]) {
    const tier = typeof entry === "object" && entry !== null ? entry as Unread<PriceTier> : {};
    const rates = readRates(tier);
    if (!rates || !rate(tier.above)) return null;
    tiers.push({ above: tier.above, ...rates });
  }
  return { ...base, tiers };
}

/** The rates a request pays: those of the largest tier its input exceeds, or the base rates. */
export function ratesFor(price: ModelPrice, inputTokens: number): PriceRates {
  return (price.tiers ?? []).reduce<{ above: number; rates: PriceRates }>(
    (best, tier) => (inputTokens > tier.above && tier.above >= best.above ? { above: tier.above, rates: tier } : best),
    { above: 0, rates: price },
  ).rates;
}

function readSnapshot(raw: unknown): PriceSnapshot | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { source, provider, askedAt, answered, prices } = raw as Record<string, unknown>;
  if (typeof source !== "string" || typeof provider !== "string" || typeof askedAt !== "number" || typeof answered !== "boolean") return null;
  if (typeof prices !== "object" || prices === null) return null;
  const read: ProviderPrices = {};
  for (const [id, entry] of Object.entries(prices)) {
    const price = typeof entry === "object" && entry !== null ? readPrice(entry as Record<string, unknown>) : null;
    if (price) read[id] = price;
  }
  return { source, provider, askedAt, answered, prices: read };
}
