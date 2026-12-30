import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { requestUrlMock } = vi.hoisted(() => ({ requestUrlMock: vi.fn() }));
vi.mock("obsidian", async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), requestUrl: requestUrlMock }));

import { AnthropicProvider } from "../../src/providers/anthropic";
import { OllamaProvider } from "../../src/providers/ollama";
import { OpenAICompatProvider } from "../../src/providers/openaiCompat";
import { ProviderRouter } from "../../src/providers/router";
import { DEFAULT_SETTINGS } from "../../src/types";
import { catalogsOver } from "../fakes/modelCatalogs";

const LIMIT = 20_000;
const never = (): Promise<never> => new Promise(() => undefined);
const json = (body: unknown) => Promise.resolve({ status: 200, json: body, text: "" });
/** Answers each request whose URL ends with a key; every other request stays unanswered. */
const answer = (replies: Record<string, unknown>): void => {
  requestUrlMock.mockImplementation(({ url }: { url: string }) => {
    const path = Object.keys(replies).find((key) => url.endsWith(key));
    return path ? json(replies[path]) : never();
  });
};
function settled(promise: Promise<unknown>): ReturnType<typeof vi.fn> {
  const done = vi.fn();
  promise.then(done, done);
  return done;
}

beforeEach(() => { vi.useFakeTimers(); requestUrlMock.mockReset(); });
afterEach(() => { vi.useRealTimers(); });

const ollama = () => new OllamaProvider("http://ollama.test", "");
const endpoint = () => new OpenAICompatProvider("http://endpoint.test", "", "");
const claude = (testModel = "") => new AnthropicProvider({ mode: "apiKey", apiKey: "sk-ant-api-test", oauthToken: "", baseUrl: "", env: {} }, { testModel: () => testModel });

describe("provider metadata requests", () => {
  it("settles an Ollama capabilities lookup that never answers, as unknown", async () => {
    answer({});
    const done = settled(ollama().capabilities("served"));
    await vi.advanceTimersByTimeAsync(LIMIT - 1);
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toHaveBeenCalledWith([]);
  });

  it("lists every chat model in order one limit after the list when no lookup answers", async () => {
    answer({ "/api/tags": { models: [{ name: "model-c" }, { name: "model-a" }, { name: "model-b" }] } });
    const done = settled(ollama().listChatModels());
    await vi.advanceTimersByTimeAsync(LIMIT);
    expect(done).toHaveBeenCalledWith(["model-c", "model-a", "model-b"]);
  });

  it.each([
    ["Ollama", () => ollama().listModels()],
    ["the endpoint", () => endpoint().listModels()],
    ["the Claude API", () => claude().listModels()],
  ])("rejects a model list %s never answers", async (_name, list) => {
    answer({});
    const done = settled(list());
    await vi.advanceTimersByTimeAsync(LIMIT);
    expect(done).toHaveBeenCalledWith(expect.objectContaining({ message: "No answer within 20 seconds." }));
  });

  it("ends a test of a chosen model that never answers", async () => {
    answer({ "/api/tags": { models: [{ name: "served" }] } });
    const local = settled(ollama().test("served"));
    const api = settled(claude("chosen").test());
    await vi.advanceTimersByTimeAsync(LIMIT);
    expect(local).toHaveBeenCalledWith({ ok: true, detail: "Connected — 1 model(s): served" });
    expect(api).toHaveBeenCalledWith({ ok: false, detail: "No answer within 20 seconds." });
  });

  it("falls back to a listed Ollama model whose lookup does not answer", async () => {
    answer({ "/api/tags": { models: [{ name: "chat" }] } });
    const router = new ProviderRouter({ ...DEFAULT_SETTINGS, ollamaModel: "chat" });
    const done = settled(router.localFallback());
    await vi.advanceTimersByTimeAsync(LIMIT);
    expect(done).toHaveBeenCalledWith({ provider: router.ollama, model: "chat" });
  });

  it("falls back to the endpoint when Ollama's list does not answer", async () => {
    answer({ "/v1/models": { data: [{ id: "served" }] } });
    const router = new ProviderRouter({ ...DEFAULT_SETTINGS, ollamaModel: "chat", openaiCompatHost: "http://endpoint.test", openaiCompatModel: "served" });
    const done = settled(router.localFallback());
    await vi.advanceTimersByTimeAsync(LIMIT);
    expect(done).toHaveBeenCalledWith({ provider: router.openaiCompat, model: "served" });
  });

  it("reports no local fallback when neither server answers", async () => {
    answer({});
    const router = new ProviderRouter({ ...DEFAULT_SETTINGS, ollamaModel: "chat", openaiCompatHost: "http://endpoint.test", openaiCompatModel: "served" });
    const done = settled(router.localFallback());
    await vi.advanceTimersByTimeAsync(2 * LIMIT);
    expect(done).toHaveBeenCalledWith(null);
  });

  it.each(["local", "custom"] as const)("keeps the %s list a picker holds when the server stops answering", async (backend) => {
    const settings = { ...DEFAULT_SETTINGS, openaiCompatHost: "http://endpoint.test" };
    const catalog = catalogsOver({ settings, router: () => ({ ollama: ollama(), openaiCompat: endpoint() }) })[backend];
    answer({ "/api/tags": { models: [{ name: "held" }] }, "/v1/models": { data: [{ id: "held" }] } });
    await catalog.refresh();
    answer({});
    const done = settled(catalog.refresh());
    await vi.advanceTimersByTimeAsync(LIMIT);
    expect(done).toHaveBeenCalledWith(false);
    expect(catalog.unavailable()).toBe(true);
    expect(catalog.models()).toEqual([{ id: "held", label: "held" }]);
  });

  it("keeps waiting for completions and embeddings", async () => {
    answer({});
    const request = { system: "", messages: [], model: "served", maxTokens: 1 };
    const pending = [
      ollama().complete(request), endpoint().complete(request), claude().complete(request),
      ollama().embed("served", ["text"]), endpoint().embed("served", ["text"]),
    ].map((promise) => settled(promise));
    await vi.advanceTimersByTimeAsync(10 * LIMIT);
    for (const done of pending) expect(done).not.toHaveBeenCalled();
    expect(requestUrlMock).toHaveBeenCalledTimes(5);
  });
});
