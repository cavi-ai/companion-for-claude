import { describe, it, expect } from "vitest";
import { ModelCatalog } from "../src/models/catalog";
import type { ApiMessage } from "../src/providers/types";
import { estimateTokens, requestChars, estimateTokensForChars, contextGauge, addUsage, EMPTY_SESSION, sessionCost, formatTokens, formatCost, type ReportedUsage } from "../src/usage/tokens";
import type { ModelPrice } from "../src/models/prices";
import { mergeUsage, parseSseChunk } from "../src/claude/sse";

function modelCatalog(device: { saved: unknown } = { saved: null }, endpoint = { scope: "one" }): ModelCatalog {
  return new ModelCatalog({
    source: { identity: () => endpoint.scope, scope: () => endpoint.scope, list: async () => [{ id: "m", label: "M" }], canonicalId: (id) => id.replace(/-\d{8}$/, "") },
    store: { load: () => JSON.parse(JSON.stringify(device.saved)) as unknown, save: (snapshot) => { device.saved = snapshot; } },
  });
}

describe("estimateTokens", () => {
  it("returns 0 for empty input", () => {
    expect(estimateTokens("")).toBe(0);
  });
  it("assumes few characters per token for a model without a usage sample", () => {
    expect(estimateTokens("x".repeat(3700))).toBeGreaterThan(1200);
    expect(estimateTokens("x".repeat(3700), modelCatalog().charsPerToken("m"))).toBeGreaterThan(1200);
  });

  it("follows the ratio a provider's reported usage gives for that model only", () => {
    const catalog = modelCatalog();
    const recordUsage = catalog.usageRecorder();
    recordUsage("m", 40_000, { input_tokens: 2_000, cache_read_input_tokens: 7_000, cache_creation_input_tokens: 1_000 });
    expect(estimateTokens("x".repeat(4000), catalog.charsPerToken("m"))).toBe(1000);
    expect(estimateTokens("x".repeat(4000), catalog.charsPerToken("other"))).toBe(estimateTokens("x".repeat(4000)));
    recordUsage("m", 40_000, { input_tokens: 20_000 });
    expect(estimateTokens("x".repeat(4000), catalog.charsPerToken("m"))).toBe(2000);
  });

  it("keeps the last ratio when a report does not cover the request", () => {
    const catalog = modelCatalog();
    const recordUsage = catalog.usageRecorder();
    recordUsage("m", 4000, { input_tokens: 1000 });
    for (const usage of [{}, { input_tokens: 0 }, { input_tokens: 3 }, { output_tokens: 50 }]) recordUsage("m", 4000, usage);
    recordUsage("m", 0, { input_tokens: 1000 });
    expect(catalog.charsPerToken("m")).toBe(4);
  });

  it("keeps ratios on the device per endpoint, across a restart and a new model list", async () => {
    const device: { saved: unknown } = { saved: null };
    const endpoint = { scope: "one" };
    modelCatalog(device, endpoint).usageRecorder()("m-20260101", 5000, { input_tokens: 1000 });
    const restarted = modelCatalog(device, endpoint);
    await restarted.refresh();
    expect(modelCatalog(device, endpoint).charsPerToken("m")).toBe(5);
    endpoint.scope = "two";
    expect(restarted.charsPerToken("m")).toBeUndefined();
  });
});

describe("requestChars", () => {
  it("counts every text the request sends, tool traffic included", () => {
    const tool = { name: "t", description: "d", input_schema: { type: "object" as const, properties: {} } };
    const messages: ApiMessage[] = [
      { role: "user", content: "12345" },
      { role: "assistant", content: [{ type: "text", text: "abc" }, { type: "tool_use", id: "1", name: "tool", input: { a: 1 } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "1", content: "result" }] },
    ];
    expect(requestChars({ system: "system", messages })).toBe(6 + 5 + 3 + 4 + '{"a":1}'.length + 6);
    expect(requestChars({ system: "", messages: [], tools: [tool] })).toBe(JSON.stringify([tool]).length);
  });

  it("measures no request that carries an image or a document", () => {
    const image: ApiMessage = { role: "user", content: [{ type: "text", text: "look" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } }] };
    expect(requestChars({ system: "system", messages: [image] })).toBeNull();
  });

  it("counts provider tool calls and skips samples with opaque tool results", () => {
    const call: ApiMessage = { role: "assistant", content: [{ type: "server_tool_use", id: "s1", name: "web_search", input: { query: "notes" } }] };
    const result: ApiMessage = { role: "assistant", content: [{ type: "web_search_tool_result", tool_use_id: "s1", content: [{ encrypted_content: "opaque" }] }] };
    expect(requestChars({ system: "", messages: [call] })).toBe("web_search".length + '{"query":"notes"}'.length);
    expect(requestChars({ system: "", messages: [call, result] })).toBeNull();
  });
});

describe("estimateTokensForChars", () => {
  it("matches estimateTokens without allocating the string", () => {
    expect(estimateTokensForChars(0)).toBe(0);
    expect(estimateTokensForChars(28)).toBe(10);
    expect(estimateTokensForChars(40, 4)).toBe(10);
    expect(estimateTokensForChars(40_000)).toBe(estimateTokens("x".repeat(40_000)));
  });
});

describe("contextGauge", () => {
  it("computes fraction and remaining against the window", () => {
    const g = contextGauge(50_000, 10_000, 1_000_000);
    expect(g.used).toBe(60_000);
    expect(g.window).toBe(1_000_000);
    expect(g.fraction).toBeCloseTo(0.06, 5);
    expect(g.remaining).toBe(940_000);
  });
  it("clamps fraction to 1 when over budget", () => {
    expect(contextGauge(2_000_000, 0, 1_000_000).fraction).toBe(1);
  });
});

describe("addUsage / sessionCost", () => {
  it("accumulates tokens and request count", () => {
    let s = { ...EMPTY_SESSION };
    s = addUsage(s, { input_tokens: 100, output_tokens: 50 });
    s = addUsage(s, { input_tokens: 200, output_tokens: 80, cache_read_input_tokens: 30 });
    expect(s).toMatchObject({ inputTokens: 300, outputTokens: 130, cacheReadTokens: 30, cacheWriteTokens: 0 });
    expect(s.requests).toHaveLength(2);
  });
  it("has no cost for a model without a price", () => {
    expect(sessionCost(addUsage(EMPTY_SESSION, { input_tokens: 1_000_000, request: { provider: "p", model: "m" } }), () => null)).toBeNull();
  });
});

describe("formatTokens / formatCost", () => {
  it("formats token magnitudes", () => {
    expect(formatTokens(950)).toBe("950");
    expect(formatTokens(1500)).toBe("1.5k");
    expect(formatTokens(42_000)).toBe("42k");
    expect(formatTokens(1_500_000)).toBe("1.5M");
  });
  it("formats costs with small-value handling", () => {
    expect(formatCost(0)).toBe("$0.00");
    expect(formatCost(0.004)).toBe("<$0.01");
    expect(formatCost(1.234)).toBe("$1.23");
  });
});

describe("SSE usage extraction", () => {
  it("merges usage, preferring later defined values", () => {
    expect(mergeUsage({ input_tokens: 10 }, { output_tokens: 5 })).toEqual({
      input_tokens: 10,
      output_tokens: 5,
      cache_read_input_tokens: undefined,
      cache_creation_input_tokens: undefined,
    });
  });
  it("reads input_tokens from message_start and output_tokens from message_delta", () => {
    const start = `data: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 1200 } } })}\n`;
    const delta = `data: ${JSON.stringify({ type: "message_delta", usage: { output_tokens: 340 } })}\n`;
    const r = parseSseChunk(start + delta);
    expect(r.usage?.input_tokens).toBe(1200);
    expect(r.usage?.output_tokens).toBe(340);
  });
});

describe("cache-aware session cost", () => {
  const request = { provider: "p", model: "m" };
  const cost = (price: ModelPrice, ...usages: ReportedUsage[]) => sessionCost(usages.reduce(addUsage, EMPTY_SESSION), () => price);
  const price = { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 };

  it("prices each bucket at its own rate", () => {
    const c = cost(price, { request, input_tokens: 500_000, output_tokens: 200_000, cache_creation_input_tokens: 100_000, cache_read_input_tokens: 2_000_000 });
    expect(c).toBeCloseTo(0.5 * 5 + 0.2 * 25 + 0.1 * 6.25 + 2 * 0.5, 6);
  });

  it("shows no cost when cached tokens have no reported rate", () => {
    const uncached = { input: 5, output: 25 };
    expect(cost(uncached, { request, input_tokens: 1_000_000 })).toBeCloseTo(5, 6);
    expect(cost(uncached, { request, input_tokens: 1_000_000, cache_read_input_tokens: 10 })).toBeNull();
  });

  it("shows no cost once the session holds usage of no known request", () => {
    expect(cost(price, { request, input_tokens: 10 }, { input_tokens: 10 })).toBeNull();
  });

  it("accumulates cache_creation_input_tokens via addUsage", () => {
    const s = addUsage(EMPTY_SESSION, { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 1000, cache_read_input_tokens: 2000 });
    expect(s.cacheWriteTokens).toBe(1000);
    expect(s.cacheReadTokens).toBe(2000);
  });

});
