import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ModelCatalog, type ModelInfo } from "../../src/models/catalog";
import { PriceCatalog, type ProviderPrices } from "../../src/models/prices";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const never = <T>(): Promise<T> => new Promise<T>(() => undefined);

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

/** Whether a promise has settled, without waiting for it. */
function watch(promise: Promise<unknown>): { settled: boolean } {
  const state = { settled: false };
  const done = (): void => { state.settled = true; };
  promise.then(done, done);
  return state;
}

describe("catalog request limit", () => {
  it("gives up on a model list after 20 seconds, keeps the list it holds and asks again ten minutes later", async () => {
    const list = vi.fn(async (): Promise<ModelInfo[]> => [{ id: "held", label: "Held" }]);
    const catalog = new ModelCatalog({ source: { identity: () => "one", scope: () => "endpoint", list } });
    await catalog.refresh(true);
    vi.setSystemTime(Date.now() + 10 * MINUTE);
    let answer!: (models: ModelInfo[]) => void;
    list.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));

    const stalled = catalog.refresh(true);
    const state = watch(stalled);
    await vi.advanceTimersByTimeAsync(20 * SECOND - 1);
    expect(state.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(state.settled).toBe(true);
    expect(await stalled).toBe(false);
    expect(catalog.unavailable()).toBe(true);

    answer([{ id: "late", label: "Late" }]);
    await vi.advanceTimersByTimeAsync(10 * MINUTE - 1);
    expect(await catalog.refresh(true)).toBe(false);
    expect(list).toHaveBeenCalledTimes(2);
    expect(catalog.models()).toEqual([{ id: "held", label: "Held" }]);

    list.mockImplementation(async () => [{ id: "next", label: "Next" }]);
    await vi.advanceTimersByTimeAsync(1);
    expect(await catalog.refresh(true)).toBe(true);
    expect(catalog.models()).toEqual([{ id: "next", label: "Next" }]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("releases a source asked on every refresh, so the next refresh asks it again", async () => {
    const list = vi.fn(() => never<ModelInfo[]>());
    const catalog = new ModelCatalog({ source: { live: true, identity: () => "server", scope: () => "server", list } });
    const state = watch(catalog.refresh());
    await vi.advanceTimersByTimeAsync(20 * SECOND);
    expect(state.settled).toBe(true);
    expect(catalog.unavailable()).toBe(true);
    list.mockImplementation(async () => [{ id: "served", label: "Served" }]);
    expect(await catalog.refresh()).toBe(true);
    expect(catalog.unavailable()).toBe(false);
  });

  it("gives up on a price lookup after 20 seconds and asks again ten minutes later", async () => {
    const prices = vi.fn(() => never<ProviderPrices>());
    const catalog = new PriceCatalog({ source: { identity: () => "prices", prices } });
    const state = watch(catalog.refresh("vendor"));
    await vi.advanceTimersByTimeAsync(20 * SECOND - 1);
    expect(state.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(state.settled).toBe(true);
    await vi.advanceTimersByTimeAsync(10 * MINUTE - 1);
    expect(await catalog.refresh("vendor")).toBe(false);
    expect(prices).toHaveBeenCalledTimes(1);
    prices.mockImplementation(async () => ({ model: { input: 1, output: 2 } }));
    await vi.advanceTimersByTimeAsync(1);
    expect(await catalog.refresh("vendor")).toBe(true);
    expect(catalog.price("vendor", "model")).toEqual({ input: 1, output: 2 });
  });
});
