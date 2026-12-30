import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";

const { requestUrlMock } = vi.hoisted(() => ({ requestUrlMock: vi.fn() }));
vi.mock("obsidian", () => ({ requestUrl: requestUrlMock }));

import { OllamaProvider } from "../../src/providers/ollama";
import type { CompletionRequest } from "../../src/providers/types";

const req: CompletionRequest = {
  system: "sys",
  messages: [{ role: "user", content: "hi" }],
  model: "llama3.1",
  maxTokens: 100,
};

/** A streaming response body that yields the given text chunks and tracks cancel(). */
function streamResponse(chunks: string[]): { res: Response; cancel: ReturnType<typeof vi.fn> } {
  const encoded = chunks.map((c) => new TextEncoder().encode(c));
  const cancel = vi.fn().mockResolvedValue(undefined);
  let i = 0;
  const res = {
    ok: true,
    body: {
      getReader: () => ({
        read: () => (i < encoded.length ? Promise.resolve({ done: false, value: encoded[i++] }) : Promise.resolve({ done: true, value: undefined })),
        cancel,
      }),
    },
  } as unknown as Response;
  return { res, cancel };
}

afterEach(() => {
  requestUrlMock.mockReset();
  vi.unstubAllGlobals();
});

it("only offers chat models during setup and rejects an embedding-only connection", async () => {
  const provider = new OllamaProvider("http://localhost:11434", "qwen");
  const tags = { status: 200, json: { models: [{ name: "embed" }, { name: "qwen" }] } };
  requestUrlMock.mockResolvedValueOnce(tags)
    .mockResolvedValueOnce({ status: 200, json: { capabilities: ["embedding"] } })
    .mockResolvedValueOnce({ status: 200, json: { capabilities: ["completion"] } })
    .mockResolvedValueOnce(tags);
  await expect(provider.listChatModels()).resolves.toEqual(["qwen"]);
  await expect(provider.test("embed")).resolves.toMatchObject({ ok: false });
});

it("reports each valid Ollama model once for setup and dropdowns", async () => {
  requestUrlMock.mockResolvedValueOnce({ status: 200, json: { models: [{ name: "model:small" }, { name: " model:small " }, null, {}, { name: "model:large" }] } });
  await expect(new OllamaProvider("http://x", "m").listModels()).resolves.toEqual(["model:small", "model:large"]);
});

describe("OllamaProvider — stream", () => {
  it("parses NDJSON lines into text and cancels the reader", async () => {
    const lines = [`${JSON.stringify({ message: { content: "Hel" }, done: false })}\n`, `${JSON.stringify({ message: { content: "lo" }, done: true })}\n`];
    const { res, cancel } = streamResponse(lines);
    vi.stubGlobal("window", { fetch: vi.fn().mockResolvedValue(res) });
    const texts: string[] = [];
    let full = "";
    await new OllamaProvider("http://localhost:11434", "llama3.1").stream(req, {
      onText: (t) => texts.push(t),
      onDone: (f) => {
        full = f;
      },
    });
    expect(texts).toEqual(["Hel", "lo"]);
    expect(full).toBe("Hello");
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("reports final token counts via onUsage", async () => {
    const lines = [
      `${JSON.stringify({ message: { content: "hi" }, done: false })}\n`,
      `${JSON.stringify({ done: true, prompt_eval_count: 12, eval_count: 34 })}\n`,
    ];
    const { res } = streamResponse(lines);
    vi.stubGlobal("window", { fetch: vi.fn().mockResolvedValue(res) });
    const onUsage = vi.fn();
    await new OllamaProvider("http://localhost:11434", "llama3.1").stream(req, { onText: () => {}, onUsage });
    expect(onUsage).toHaveBeenCalledWith({ input_tokens: 12, output_tokens: 34 });
  });

  it("cancels the reader when an error line aborts the stream", async () => {
    const lines = [`${JSON.stringify({ error: "model not found" })}\n`];
    const { res, cancel } = streamResponse(lines);
    vi.stubGlobal("window", { fetch: vi.fn().mockResolvedValue(res) });
    let err: Error | undefined;
    await new OllamaProvider("http://localhost:11434", "llama3.1").stream(req, {
      onText: () => {},
      onError: (e) => {
        err = e;
      },
    });
    expect(err?.message).toContain("model not found");
    expect(cancel).toHaveBeenCalledOnce();
  });
});

describe("OllamaProvider — capabilities cache", () => {
  it("does not cache a transient failure, so a later probe succeeds", async () => {
    vi.useFakeTimers();
    try {
      const provider = new OllamaProvider("http://localhost:11434", "llama3.1");
      requestUrlMock
        .mockRejectedValueOnce(new Error("ECONNREFUSED"))
        .mockResolvedValueOnce({ status: 200, json: { capabilities: ["tools", "thinking"] } });

      expect(await provider.capabilities("llama3.1")).toEqual([]);
      // A failure is remembered only for the short TTL; after it, the next call retries.
      vi.advanceTimersByTime(31_000);
      expect(await provider.capabilities("llama3.1")).toEqual(["tools", "thinking"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("caches a successful result", async () => {
    const provider = new OllamaProvider("http://localhost:11434", "llama3.1");
    requestUrlMock.mockResolvedValue({ status: 200, json: { capabilities: ["tools"] } });
    await provider.capabilities("llama3.1");
    await provider.capabilities("llama3.1");
    expect(requestUrlMock).toHaveBeenCalledTimes(1);
  });
});

describe("OllamaProvider without a chosen model", () => {
  beforeEach(() => requestUrlMock.mockReset());
  const provider = () => new OllamaProvider("http://localhost:11434", "");
  const blank = { ...req, model: "" };

  it("asks for a chat model instead of sending a request without one", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("window", { fetch });
    const onError = vi.fn();
    await provider().stream(blank, { onText: () => {}, onError });
    expect(onError.mock.calls[0]?.[0]).toMatchObject({ message: expect.stringMatching(/^No Ollama model selected/) });
    await expect(provider().complete(blank)).rejects.toThrow(/^No Ollama model selected/);
    expect(await provider().capabilities("")).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
    expect(requestUrlMock).not.toHaveBeenCalled();
  });

  it("asks for an embedding model", async () => {
    await expect(provider().embed(" ", ["text"])).rejects.toThrow(/^No embedding model selected/);
    expect(requestUrlMock).not.toHaveBeenCalled();
  });

  it("does not connect a server until one of its models is chosen", async () => {
    requestUrlMock.mockResolvedValue({ status: 200, json: { models: [{ name: "served:4b" }] } });
    expect(await provider().test("")).toEqual({ ok: false, detail: expect.stringMatching(/^No Ollama model selected/) });
    expect(await provider().test()).toMatchObject({ ok: true });
  });
});
