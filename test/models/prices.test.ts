import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { modelsDevPrices } from "../../src/models/modelsDev";
import { PriceCatalog } from "../../src/models/prices";
import type { TokenUsage } from "../../src/claude/sse";
import { addUsage, EMPTY_SESSION, sessionCost } from "../../src/usage/tokens";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const body = {
  vendor: { id: "vendor", models: {
    "model-a": { cost: { input: 2, output: 10, cache_read: 0.2, cache_write: 2.5 } },
    "model-b": { cost: { input: 1, output: 5 } },
    "model-free-of-data": {},
  } },
  other: { id: "other", models: { "model-c": { cost: { input: 9, output: 9 } } } },
};

function rig(get: (url: string) => Promise<unknown>, device = new Map<string, unknown>()) {
  const settings = { url: "https://prices.test/api.json" };
  const catalog = new PriceCatalog({
    source: modelsDevPrices({ url: () => settings.url, get }),
    canonicalId: (id) => id.replace(/-\d{8}$/, ""),
    store: { load: () => JSON.parse(JSON.stringify(device.get("prices") ?? null)) as unknown, save: (value) => void device.set("prices", value) },
  });
  return { catalog, settings, device };
}

beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); });
afterEach(() => { vi.useRealTimers(); });

describe("price catalog", () => {
  it("prices a listed model and its dated snapshot, and nothing it does not list", async () => {
    const { catalog } = rig(async () => body);
    expect(catalog.price("vendor", "model-a")).toBeNull();
    expect(await catalog.refresh("vendor")).toBe(true);
    expect(catalog.price("vendor", "model-a")).toEqual({ input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 });
    expect(catalog.price("vendor", "model-b-20260101")).toEqual({ input: 1, output: 5 });
    for (const id of ["model-free-of-data", "model-c", "constructor"]) expect(catalog.price("vendor", id)).toBeNull();
    expect(catalog.price("other", "model-c")).toBeNull();
  });

  it("asks a catalog that answered again after a day, across restarts", async () => {
    const get = vi.fn(async (): Promise<unknown> => body);
    const { catalog, device } = rig(get);
    await Promise.all([catalog.refresh("vendor"), catalog.refresh("vendor")]);
    const restarted = rig(get, device).catalog;
    expect(restarted.price("vendor", "model-b")).toEqual({ input: 1, output: 5 });
    vi.setSystemTime(Date.now() + DAY - 1);
    expect(await restarted.refresh("vendor")).toBe(false);
    expect(get).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() + 1);
    await restarted.refresh("vendor");
    expect(get).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["fails", async (): Promise<unknown> => { throw new Error("offline"); }],
    ["returns nothing for the provider", async (): Promise<unknown> => ({ other: body.other })],
  ])("asks again after ten minutes when a lookup %s, keeping the prices it holds", async (_case, unanswered) => {
    const get = vi.fn(async (): Promise<unknown> => body);
    const { catalog, device } = rig(get);
    await catalog.refresh("vendor");
    vi.setSystemTime(Date.now() + DAY);
    get.mockImplementation(unanswered);
    expect(await catalog.refresh("vendor")).toBe(false);
    const restarted = rig(get, device).catalog;
    vi.setSystemTime(Date.now() + 10 * MINUTE - 1);
    expect(await restarted.refresh("vendor")).toBe(false);
    expect(get).toHaveBeenCalledTimes(2);
    expect(restarted.price("vendor", "model-b")).toEqual({ input: 1, output: 5 });

    vi.setSystemTime(Date.now() + 1);
    get.mockImplementation(async () => ({ vendor: { models: { "model-b": { cost: { input: 3, output: 6 } } } } }));
    expect(await restarted.refresh("vendor")).toBe(true);
    expect(restarted.price("vendor", "model-b")).toEqual({ input: 3, output: 6 });
  });

  it("shows a first price within ten minutes of a failed first lookup", async () => {
    const get = vi.fn(async (): Promise<unknown> => { throw new Error("offline"); });
    const { catalog } = rig(get);
    expect(await catalog.refresh("vendor")).toBe(false);
    get.mockImplementation(async () => body);
    vi.setSystemTime(Date.now() + 10 * MINUTE);
    expect(await catalog.refresh("vendor")).toBe(true);
    expect(catalog.price("vendor", "model-a")).toMatchObject({ input: 2 });
  });

  it("keeps only the asked provider's prices on the device", async () => {
    const { catalog, device } = rig(async () => body);
    await catalog.refresh("vendor");
    expect(device.get("prices")).toMatchObject({ provider: "vendor", prices: { "model-a": { input: 2 }, "model-b": { input: 1 } } });
    expect(JSON.stringify(device.get("prices"))).not.toContain("model-c");
  });

  it("asks nothing and prices nothing while the catalog address is blank", async () => {
    const get = vi.fn(async () => body);
    const { catalog, settings } = rig(get);
    await catalog.refresh("vendor");
    settings.url = " ";
    vi.setSystemTime(Date.now() + DAY);
    expect(await catalog.refresh("vendor")).toBe(false);
    expect(get).toHaveBeenCalledTimes(1);
    expect(catalog.price("vendor", "model-a")).toBeNull();
  });

  it.each([null, "text", {}, { vendor: null }, { vendor: { models: [] } }])("has no prices in a malformed catalog %j", async (malformed) => {
    const { catalog } = rig(async () => malformed);
    expect(await catalog.refresh("vendor")).toBe(false);
    expect(catalog.price("vendor", "model-a")).toBeNull();
  });
});

/** Cost entries as the catalog lists them. */
const HAIKU = { input: 0.1, output: 0.5, cache_read: 0.01, cache_write: 0.125, tiers: [{ input: 0.5, output: 2.5, cache_read: 0.05, cache_write: 0.625, tier: { type: "context", size: 100000 } }] };
const QWEN = {
  input: 0.3, output: 1.5, cache_read: 0.06, cache_write: 0.375,
  tiers: [
    { input: 0.5, output: 2.5, cache_read: 0.1, cache_write: 0.625, tier: { type: "context", size: 32000 } },
    { input: 0.8, output: 4, cache_read: 0.16, cache_write: 1, tier: { type: "context", size: 128000 } },
    { input: 1.6, output: 9.6, cache_read: 0.32, cache_write: 2, tier: { type: "context", size: 256000 } },
  ],
};
const GPT = { input: 30, output: 180, tiers: [{ input: 60, output: 270, tier: { type: "context", size: 272000 } }], context_over_200k: { input: 60, output: 270 } };
const GROK_OVER_200K = { input: 1.25, output: 2.5, cache_read: 0.2, context_over_200k: { input: 2.5, output: 5, cache_read: 0.4 } };

describe("tiered prices", () => {
  const cost = async (listed: unknown, ...usages: TokenUsage[]): Promise<number | null> => {
    const device = new Map<string, unknown>();
    const answer = async (): Promise<unknown> => ({ vendor: { models: { model: { cost: listed }, plain: { cost: { input: 1, output: 1 } } } } });
    await rig(answer, device).catalog.refresh("vendor");
    const { catalog } = rig(answer, device);
    const request = { provider: "vendor", model: "model" };
    return sessionCost(usages.reduce((session, usage) => addUsage(session, { ...usage, request }), EMPTY_SESSION), (ref) => catalog.price(ref.provider, ref.model));
  };

  it.each([
    ["at the tier size", HAIKU, 100_000, 0.1],
    ["over the tier size", HAIKU, 100_001, 0.5],
    ["under every tier", QWEN, 32_000, 0.3],
    ["in the first tier", QWEN, 128_000, 0.5],
    ["in the middle tier", QWEN, 256_000, 0.8],
    ["over the last tier", QWEN, 900_000, 1.6],
    ["under a listed tier size when the 200k key is there too", GPT, 250_000, 30],
    ["over that tier size", GPT, 272_001, 60],
    ["at 200k tokens with only the 200k key", GROK_OVER_200K, 200_000, 1.25],
    ["over 200k tokens with only the 200k key", GROK_OVER_200K, 200_001, 2.5],
  ])("prices a request %s", async (_case, listed, input, perMillion) => {
    expect(await cost(listed, { input_tokens: input })).toBeCloseTo((input / 1_000_000) * perMillion, 9);
  });

  it("selects the tier with cached input counted, and prices every bucket at that tier", async () => {
    const usage = { input_tokens: 1_000, output_tokens: 2_000, cache_read_input_tokens: 90_000, cache_creation_input_tokens: 10_000 };
    expect(await cost(HAIKU, usage)).toBeCloseTo((1_000 * 0.5 + 2_000 * 2.5 + 90_000 * 0.05 + 10_000 * 0.625) / 1_000_000, 9);
  });

  it("sums requests priced each at its own tier, not the session total at one", async () => {
    expect(await cost(HAIKU, { input_tokens: 60_000 }, { input_tokens: 60_000 }, { input_tokens: 200_000 })).toBeCloseTo((120_000 * 0.1 + 200_000 * 0.5) / 1_000_000, 9);
  });

  it.each([
    { tiers: "none" },
    { tiers: [{ input: 1, output: 2 }] },
    { tiers: [{ input: 1, output: 2, tier: { type: "requests", size: 10 } }] },
    { tiers: [{ input: 1, tier: { type: "context", size: 1000 } }] },
    { tiers: [{ input: 1, output: 2, tier: { type: "context", size: "1000" } }] },
    { context_over_200k: { output: 2 } },
    { context_over_200k: null },
  ])("shows no cost for unreadable tiers %j", async (tiers) => {
    expect(await cost({ input: 1, output: 2, ...tiers }, { input_tokens: 10 })).toBeNull();
  });

  it("shows no cost when a tier lacks the rate for cached input it applies to", async () => {
    const listed = { input: 1.25, output: 10, cache_read: 0.125, tiers: [{ input: 2.5, output: 15, tier: { type: "context", size: 200000 } }] };
    expect(await cost(listed, { input_tokens: 10, cache_read_input_tokens: 100_000 })).toBeGreaterThan(0);
    expect(await cost(listed, { input_tokens: 10, cache_read_input_tokens: 300_000 })).toBeNull();
  });
});
