import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { requestUrlMock } = vi.hoisted(() => ({ requestUrlMock: vi.fn() }));
vi.mock("obsidian", async (original) => ({ ...(await original<object>()), requestUrl: requestUrlMock }));

import { providerTurnRunner } from "../../src/agent/loop";
import type { StandingOrder } from "../../src/orders/order";
import { renderOrderRun } from "../../src/orders/output";
import { runOrder } from "../../src/orders/runner";
import { AnthropicProvider } from "../../src/providers/anthropic";
import { ProviderRouter } from "../../src/providers/router";
import type { CompletionRequest } from "../../src/providers/types";
import { DEFAULT_SETTINGS } from "../../src/types";

const provider = (): AnthropicProvider => new AnthropicProvider({ mode: "apiKey", apiKey: "sk-ant-api-test", oauthToken: "", baseUrl: "" });
const request: CompletionRequest = { system: "sys", messages: [{ role: "user", content: "hi" }], model: "m", maxTokens: 100 };
const explanation = "This request was declined; see the billing and quota policy.";
const DECLINED = `The model declined this request (category: cyber). ${explanation}`;

/** A buffered Messages API reply that was declined after some text. */
const declinedMessage = {
  id: "msg_1", type: "message", role: "assistant", model: "m",
  content: [{ type: "text", text: "Partial" }],
  stop_reason: "refusal",
  stop_details: { type: "refusal", category: "cyber", explanation },
  usage: { input_tokens: 10, output_tokens: 2 },
};
const event = (value: unknown): string => `data: ${JSON.stringify(value)}\n\n`;
const declinedStream = (): Response => new Response([
  event({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Partial" } }),
  event({ type: "message_delta", delta: { stop_reason: "refusal", stop_details: declinedMessage.stop_details } }),
].join(""), { status: 200 });

const realFetch = window.fetch;
const streamed = (respond: () => Promise<Response>): void => { window.fetch = vi.fn(respond) as typeof window.fetch; };
beforeEach(() => { requestUrlMock.mockReset().mockResolvedValue({ status: 200, text: "", json: declinedMessage }); });
afterEach(() => { window.fetch = realFetch; });

describe("a declined request outside chat", () => {
  it("fails a buffered completion with the category and explanation", async () => {
    await expect(provider().complete(request)).rejects.toThrow(DECLINED);
  });

  it.each(["buffered", "cancellable"])("fails a %s utility completion with the category and explanation", async (kind) => {
    streamed(async () => declinedStream());
    const router = new ProviderRouter({ ...DEFAULT_SETTINGS, apiKey: "sk-ant-api-test", model: request.model });
    const signal = kind === "cancellable" ? { signal: new AbortController().signal } : {};
    await expect(router.completeResolved(router.resolve("utility"), { system: "s", user: "u", maxTokens: 10, ...signal })).rejects.toThrow(DECLINED);
  });

  it("fails a standing order and keeps the partial text out of its note", async () => {
    streamed(async () => declinedStream());
    const order: StandingOrder = { id: "o.md", name: "Review", path: "o.md", prompt: "Review.", enabled: true, onNote: { folder: "In" } };
    const runner = providerTurnRunner({ stream: (req, handlers) => provider().stream(req, handlers), execute: async () => { throw new Error("no tools"); }, maxIterations: 2 });
    const result = await runOrder(order, { kind: "schedule" }, new Date(2026, 0, 1), {
      vaultTools: [], toolsSupported: false, readNote: async () => "",
      runTurn: ({ prompt }) => runner.run({ ...request, messages: [{ role: "user", content: prompt }] }, { onText: () => undefined }),
    });
    expect(result.error?.message).toBe(DECLINED);
    const note = renderOrderRun(order, { kind: "schedule" }, result);
    expect(note).toContain(`Run failed: ${DECLINED}`);
    expect(note).not.toContain("Partial");
  });

  it("reaches a chat turn as a refusal when the buffered retry is declined", async () => {
    streamed(() => Promise.reject(new TypeError("Failed to fetch")));
    const onText = vi.fn();
    const onError = vi.fn();
    const onRefusal = vi.fn();
    await provider().stream(request, { onText, onError, onRefusal });
    expect(onRefusal).toHaveBeenCalledWith({ category: "cyber", explanation });
    expect(onText).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });
});
