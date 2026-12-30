import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";

const { requestUrlMock } = vi.hoisted(() => ({ requestUrlMock: vi.fn() }));

vi.mock("obsidian", () => ({ Platform: { isDesktop: false }, requestUrl: requestUrlMock }));
import { AnthropicProvider, buildRequestBody } from "../src/providers/anthropic";
import type { ResolvedAuth } from "../src/providers/auth";
import type { AnthropicToolDef, CompletionRequest } from "../src/providers/types";
import { toApiMessages } from "../src/conversations/store";
import { capsOf } from "./fakes/modelsApi";

const apiKeyAuth: ResolvedAuth = { credential: "sk-ant-api-test", scheme: "key", baseUrl: "https://api.anthropic.com", isOAuth: false };
const oauthAuth: ResolvedAuth = { credential: "sk-ant-oat-test", scheme: "bearer", baseUrl: "https://api.anthropic.com", isOAuth: true };

const tools: AnthropicToolDef[] = [
  { name: "vault_search", description: "s", input_schema: { type: "object" } },
  { name: "note_read", description: "r", input_schema: { type: "object" } },
];

const baseReq: CompletionRequest = {
  system: "Be concise.",
  messages: [{ role: "user", content: "hi" }],
  model: "claude-sonnet-4-6",
  maxTokens: 1000,
};

describe("buildRequestBody", () => {
  it("places cache_control on system, last tool, and latest user message (API key)", () => {
    const body = JSON.parse(buildRequestBody({ ...baseReq, tools }, true, apiKeyAuth));
    expect(body.system).toEqual([{ type: "text", text: "Be concise.", cache_control: { type: "ephemeral" } }]);
    expect(body.tools[0]).not.toHaveProperty("cache_control");
    expect(body.tools[1]).toMatchObject({ name: "note_read", cache_control: { type: "ephemeral" } });
    expect(body.messages[0].content).toEqual([{ type: "text", text: "hi", cache_control: { type: "ephemeral" } }]);
  });

  it("keeps the OAuth identity as untouched block 0", () => {
    const body = JSON.parse(buildRequestBody(baseReq, true, oauthAuth));
    expect(body.system[0]).toEqual({ type: "text", text: "You are Claude Code, Anthropic's official CLI for Claude." });
    expect(body.system[1]).toMatchObject({ text: "Be concise.", cache_control: { type: "ephemeral" } });
  });

  it("sends no UI-only message fields on a second turn (issue #7)", () => {
    const body = JSON.parse(
      buildRequestBody(
        {
          ...baseReq,
          messages: toApiMessages([
            { role: "user", content: "first question" },
            {
              role: "assistant",
              content: "answer",
              toolTrace: [{ name: "vault_search", argsSummary: "q", resultPreview: "r", ok: true }],
            },
            { role: "user", content: "second question" },
          ]),
        },
        true,
        apiKeyAuth,
      ),
    );
    expect(body.messages).toHaveLength(3);
    for (const m of body.messages) expect(Object.keys(m).sort()).toEqual(["content", "role"]);
  });

  it("puts a JSON request's response schema into the system prompt", () => {
    const schema = { type: "object", properties: { verdicts: { type: "array" } }, required: ["verdicts"] };
    const body = JSON.parse(buildRequestBody({ ...baseReq, responseFormat: "json", responseSchema: schema }, false, apiKeyAuth));
    expect(body.system[0].text).toBe(`Be concise.\n\nReply with one JSON object that matches this JSON Schema:\n${JSON.stringify(schema)}`);
    const plain = JSON.parse(buildRequestBody({ ...baseReq, responseSchema: schema }, false, apiKeyAuth));
    expect(plain.system[0].text).toBe("Be concise.");
  });

  it("omits the tools key when no tools are set", () => {
    const body = JSON.parse(buildRequestBody(baseReq, true, apiKeyAuth));
    expect(body).not.toHaveProperty("tools");
  });

  it("passes tool_use / tool_result block messages through", () => {
    const req: CompletionRequest = {
      ...baseReq,
      messages: [
        { role: "user", content: "go" },
        { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "vault_search", input: { query: "x" } }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "hits" }] },
      ],
    };
    const body = JSON.parse(buildRequestBody(req, true, apiKeyAuth));
    expect(body.messages[1].content[0]).toMatchObject({ type: "tool_use", id: "t1", input: { query: "x" } });
    expect(body.messages[2].content[0]).toMatchObject({ type: "tool_result", tool_use_id: "t1", cache_control: { type: "ephemeral" } });
  });

  it("removes Anthropic-rejected top-level schema unions without changing nested property schemas", () => {
    const unionSchema = {
      type: "object",
      properties: {
        source: {
          anyOf: [{ type: "string" }, { type: "number" }],
        },
      },
      required: ["source"],
      oneOf: [{ required: ["source"] }],
      anyOf: [{ required: ["source"] }],
      allOf: [{ properties: { source: { type: "string" } } }],
    };

    const body = JSON.parse(buildRequestBody({
      ...baseReq,
      tools: [{ name: "research_source_import", description: "Import a source.", input_schema: unionSchema }],
    }, true, apiKeyAuth));

    expect(body.tools[0].input_schema).toEqual({
      type: "object",
      properties: {
        source: {
          anyOf: [{ type: "string" }, { type: "number" }],
        },
      },
      required: ["source"],
    });
    expect(unionSchema).toHaveProperty("oneOf");
    expect(unionSchema).toHaveProperty("anyOf");
    expect(unionSchema).toHaveProperty("allOf");
  });

  it("keeps supported model-aware fields (temperature/thinking) working", () => {
    const body = JSON.parse(buildRequestBody({ ...baseReq, temperature: 0.2, thinking: { type: "adaptive" }, thinkingDisplay: "summarized" }, true, apiKeyAuth, capsOf(baseReq.model)));
    expect(body.temperature).toBe(0.2);
    expect(body.thinking).toEqual({ type: "adaptive", display: "summarized" });
  });

  it.each(["claude-opus-5-5", "claude-fable-5-1", "claude-fable-5"])(
    "drops thinking the model cannot turn off for %s (utility calls send disabled)",
    (model) => {
      const disabled = JSON.parse(buildRequestBody({ ...baseReq, model, thinking: { type: "disabled" } }, false, apiKeyAuth, capsOf(model)));
      expect(disabled).not.toHaveProperty("thinking");
      const budget = JSON.parse(buildRequestBody({ ...baseReq, model, thinking: { type: "enabled", budget_tokens: 2048 } }, false, apiKeyAuth, capsOf(model)));
      expect(budget).not.toHaveProperty("thinking");
      const adaptive = JSON.parse(buildRequestBody({ ...baseReq, model, thinking: { type: "adaptive" }, thinkingDisplay: "summarized" }, false, apiKeyAuth, capsOf(model)));
      expect(adaptive.thinking).toEqual({ type: "adaptive", display: "summarized" });
    },
  );

  it("maps a utility call's disabled thinking to between_tools on Sonnet 5.5 and caps effort at high", () => {
    const body = JSON.parse(buildRequestBody({ ...baseReq, model: "claude-sonnet-5-5", thinking: { type: "disabled" }, thinkingDisplay: "omitted", outputConfig: { effort: "xhigh" } }, false, apiKeyAuth, capsOf("claude-sonnet-5-5")));
    expect(body.thinking).toEqual({ type: "between_tools" });
    expect(body.output_config).toEqual({ effort: "high" });
  });

  it("still sends disabled thinking to models that accept it", () => {
    const body = JSON.parse(buildRequestBody({ ...baseReq, model: "claude-sonnet-5", thinking: { type: "disabled" } }, false, apiKeyAuth, capsOf("claude-sonnet-5")));
    expect(body.thinking).toEqual({ type: "disabled" });
  });

  it.each([
    "claude-sonnet-5",
    "claude-opus-4-7",
    "claude-opus-4-8",
    "claude-opus-5",
    "claude-fable-5",
    "claude-mythos-5",
    "claude-mythos-preview",
  ])(
    "omits temperature for %s before sending the Anthropic request",
    (model) => {
      const body = JSON.parse(buildRequestBody({ ...baseReq, model, temperature: 0.2 }, false, apiKeyAuth, capsOf(model)));
      expect(body).not.toHaveProperty("temperature");
    },
  );

  it("turns thinking off for a Haiku 5.5 utility call and caps its effort at high", () => {
    const body = JSON.parse(buildRequestBody({ ...baseReq, model: "claude-haiku-5-5", thinking: { type: "disabled" }, outputConfig: { effort: "max" } }, false, apiKeyAuth, capsOf("claude-haiku-5-5")));
    expect(body.thinking).toEqual({ type: "disabled" });
    expect(body.output_config).toEqual({ effort: "high" });
  });

  it.each([{ type: "disabled" }, { type: "adaptive" }, { type: "enabled", budget_tokens: 2048 }] as const)("sends required fields only for an unreported model with $type thinking", thinking => {
    const body = JSON.parse(buildRequestBody({ ...baseReq, model: "vendor-model-1", temperature: 0.2, thinking, outputConfig: { effort: "high" } }, false, apiKeyAuth));
    expect(body).not.toHaveProperty("temperature");
    expect(body).not.toHaveProperty("thinking");
    expect(body).not.toHaveProperty("output_config");
    expect(body).toMatchObject({ model: "vendor-model-1", max_tokens: baseReq.maxTokens });
  });

  it("drops adaptive thinking and effort for a budget-only model", () => {
    const model = "claude-haiku-4-5-20251001";
    const body = JSON.parse(buildRequestBody({ ...baseReq, model, thinking: { type: "adaptive" }, outputConfig: { effort: "high" } }, true, apiKeyAuth, capsOf(model)));
    expect(body).not.toHaveProperty("thinking");
    expect(body).not.toHaveProperty("output_config");
  });

  it("keeps a fixed thinking budget when an adaptive model also reports budget support", () => {
    const thinking = { type: "enabled", budget_tokens: 2048 } as const;
    const body = JSON.parse(buildRequestBody({ ...baseReq, maxTokens: 4096, thinking }, true, apiKeyAuth, capsOf(baseReq.model)));
    expect(body.thinking).toEqual(thinking);
  });
});

// ---- streaming behavior (window.fetch mocked) ----

function sseResponse(lines: string[]): Response {
  const enc = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      for (const l of lines) c.enqueue(enc.encode(l));
      c.close();
    },
  });
  return { ok: true, body } as unknown as Response;
}

const evt = (o: unknown) => `data: ${JSON.stringify(o)}\n`;

function provider(): AnthropicProvider {
  return new AnthropicProvider({ mode: "apiKey", apiKey: "sk-ant-api-test", oauthToken: "", baseUrl: "" });
}

beforeEach(() => requestUrlMock.mockReset());
afterEach(() => vi.unstubAllGlobals());

describe("AnthropicProvider auth transport consistency", () => {
  it("keeps an API key on x-api-key for both connection test and streaming chat", async () => {
    requestUrlMock.mockResolvedValue({ status: 200, text: "", json: {} });
    const fetchMock = vi.fn().mockResolvedValue(sseResponse([
      evt({ type: "content_block_delta", delta: { type: "text_delta", text: "ok" } }),
      evt({ type: "message_delta", delta: { stop_reason: "end_turn" } }),
    ]));
    vi.stubGlobal("window", { fetch: fetchMock });
    const subject = new AnthropicProvider({
      mode: "apiKey",
      apiKey: "sk-ant-api-active",
      oauthToken: "sk-ant-oat-unused",
      baseUrl: "",
    }, { testModel: () => "claude-opus-5-6" });

    await subject.test();
    await subject.stream(baseReq, { onText: vi.fn() });

    const testHeaders = requestUrlMock.mock.calls[0]?.[0].headers as Record<string, string>;
    const chatHeaders = fetchMock.mock.calls[0]?.[1]?.headers as Record<string, string>;
    expect(JSON.parse(requestUrlMock.mock.calls[0]?.[0].body as string)).toMatchObject({ model: "claude-opus-5-6", max_tokens: 1 });
    expect(testHeaders["x-api-key"]).toBe("sk-ant-api-active");
    expect(chatHeaders["x-api-key"]).toBe("sk-ant-api-active");
    expect(testHeaders).not.toHaveProperty("authorization");
    expect(chatHeaders).not.toHaveProperty("authorization");
  });

  it("keeps a long-term OAuth token on the native bearer path for test and agent chat on mobile", async () => {
    requestUrlMock
      .mockResolvedValueOnce({ status: 200, text: "", json: {} })
      .mockResolvedValueOnce({
        status: 200,
        text: [
          evt({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t1", name: "vault_search", input: {} } }),
          evt({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"query":"x"}' } }),
          evt({ type: "content_block_stop", index: 0 }),
          evt({ type: "message_delta", delta: { stop_reason: "tool_use" } }),
        ].join(""),
        json: {},
      });
    const fetchMock = vi.fn();
    vi.stubGlobal("window", { fetch: fetchMock });
    const subject = new AnthropicProvider({
      mode: "oauthToken",
      apiKey: "sk-ant-api-unused",
      oauthToken: "sk-ant-oat-active",
      baseUrl: "",
    }, { testModel: () => "claude-opus-5-6" });
    const onToolUse = vi.fn();

    await subject.test();
    await subject.stream({ ...baseReq, tools }, { onText: vi.fn(), onToolUse });

    expect(requestUrlMock).toHaveBeenCalledTimes(2);
    expect(fetchMock).not.toHaveBeenCalled();
    for (const [options] of requestUrlMock.mock.calls) {
      expect(options.headers.authorization).toBe("Bearer sk-ant-oat-active");
      expect(options.headers["anthropic-beta"]).toBe("oauth-2025-04-20");
      expect(options.headers).not.toHaveProperty("x-api-key");
    }
    const testBody = JSON.parse(String(requestUrlMock.mock.calls[0]?.[0].body)) as { system: Array<{ text: string }> };
    const chatBody = JSON.parse(String(requestUrlMock.mock.calls[1]?.[0].body)) as { system: Array<{ text: string }> };
    expect(testBody.system[0]?.text).toBe("You are Claude Code, Anthropic's official CLI for Claude.");
    expect(chatBody.system[0]?.text).toBe("You are Claude Code, Anthropic's official CLI for Claude.");
    expect(onToolUse).toHaveBeenCalledWith({ type: "tool_use", id: "t1", name: "vault_search", input: { query: "x" } });
  });
});

describe("AnthropicProvider.stream tool use", () => {
  it("fires onToolUse and onStopReason for a tool_use turn", async () => {
    const lines = [
      evt({ type: "content_block_delta", delta: { type: "text_delta", text: "Searching. " } }),
      evt({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "t1", name: "vault_search", input: {} } }),
      evt({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"query":"x"}' } }),
      evt({ type: "content_block_stop", index: 1 }),
      evt({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 9 } }),
    ];
    vi.stubGlobal("window", { fetch: vi.fn().mockResolvedValue(sseResponse(lines)) });
    const onToolUse = vi.fn();
    const onStopReason = vi.fn();
    const onDone = vi.fn();
    await provider().stream({ ...baseReq, tools }, { onText: vi.fn(), onToolUse, onStopReason, onDone });
    expect(onToolUse).toHaveBeenCalledWith({ type: "tool_use", id: "t1", name: "vault_search", input: { query: "x" } });
    expect(onStopReason).toHaveBeenCalledWith("tool_use");
    expect(onDone).toHaveBeenCalledWith("Searching. ");
  });

  it("reports the finished message once, before the turn is done", async () => {
    const lines = [
      evt({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } }),
      evt({ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig1" } }),
      evt({ type: "content_block_stop", index: 0 }),
      evt({ type: "content_block_start", index: 1, content_block: { type: "text", text: "" } }),
      evt({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Hi" } }),
      evt({ type: "content_block_stop", index: 1 }),
      evt({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } }),
    ];
    vi.stubGlobal("window", { fetch: vi.fn().mockResolvedValue(sseResponse(lines)) });
    const seen: unknown[] = [];
    await provider().stream(baseReq, { onText: vi.fn(), onMessage: (message) => seen.push(message), onDone: (full) => seen.push(full) });
    expect(seen).toEqual([
      { content: [{ type: "thinking", thinking: "", signature: "sig1" }, { type: "text", text: "Hi" }], stopReason: "end_turn", usage: { output_tokens: 3 } },
      "Hi",
    ]);
  });

  it("suppresses the buffered fallback when tools are set", async () => {
    vi.stubGlobal("window", { fetch: vi.fn().mockRejectedValue(new Error("boom")) });
    const onError = vi.fn();
    const onDone = vi.fn();
    await provider().stream({ ...baseReq, tools }, { onText: vi.fn(), onError, onDone });
    expect(onError).toHaveBeenCalled();
    expect(onError.mock.calls[0]?.[0]?.message).toBe("boom");
    expect(onDone).not.toHaveBeenCalled();
  });
});

describe("AnthropicProvider.stream error handling", () => {
  it("surfaces an HTTP error once without sending a second request", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: { message: "slow down" } }), { status: 429 }));
    vi.stubGlobal("window", { fetch: fetchMock });
    requestUrlMock.mockResolvedValue({ status: 429, text: JSON.stringify({ error: { message: "second attempt" } }), json: {} });
    const onError = vi.fn();
    await provider().stream(baseReq, { onText: vi.fn(), onError });
    expect(fetchMock.mock.calls.length + requestUrlMock.mock.calls.length).toBe(1);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[0]).toMatchObject({ message: "Anthropic API 429: slow down", status: 429 });
  });

  it.each([
    ["the connection fails", () => Promise.reject(new TypeError("Failed to fetch"))],
    ["a successful response has no readable body", () => Promise.resolve(new Response(null, { status: 200 }))],
  ])("answers from the buffered request when %s", async (_name, respond) => {
    vi.stubGlobal("window", { fetch: vi.fn(respond) });
    requestUrlMock.mockResolvedValue({ status: 200, text: "", json: { content: [{ type: "text", text: "buffered" }] } });
    const onError = vi.fn();
    const onDone = vi.fn();
    await provider().stream(baseReq, { onText: vi.fn(), onError, onDone });
    expect(onDone).toHaveBeenCalledWith("buffered");
    expect(onError).not.toHaveBeenCalled();
  });

  it("does NOT replay a buffered fallback once text has already streamed (no duplication)", async () => {
    // Partial text arrives, THEN the stream errors. Replaying the full reply on
    // top of the partial would duplicate it in the UI, so we surface the error.
    const lines = [
      evt({ type: "content_block_delta", delta: { type: "text_delta", text: "Partial answer" } }),
      evt({ type: "error", error: { message: "mid-stream boom" } }),
    ];
    vi.stubGlobal("window", { fetch: vi.fn().mockResolvedValue(sseResponse(lines)) });
    const onText = vi.fn();
    const onError = vi.fn();
    const onDone = vi.fn();
    await provider().stream(baseReq, { onText, onError, onDone });
    expect(onText).toHaveBeenCalledTimes(1);
    expect(onText).toHaveBeenCalledWith("Partial answer");
    expect(onError.mock.calls[0]?.[0]?.message).toBe("mid-stream boom");
    expect(onDone).not.toHaveBeenCalled();
  });

  it.each([
    ["with details", { type: "refusal", category: "cyber", explanation: "Declined." }, { category: "cyber", explanation: "Declined." }],
    ["without details", null, { category: null, explanation: null }],
  ])("reports a refusal %s before the turn is done and keeps the streamed text", async (_name, stop_details, expected) => {
    const lines = [
      evt({ type: "content_block_delta", delta: { type: "text_delta", text: "Partial" } }),
      evt({ type: "message_delta", delta: { stop_reason: "refusal", stop_details } }),
    ];
    vi.stubGlobal("window", { fetch: vi.fn().mockResolvedValue(sseResponse(lines)) });
    const events: unknown[] = [];
    await provider().stream(baseReq, {
      onText: vi.fn(),
      onRefusal: (details) => events.push(details),
      onDone: (full) => events.push(full),
    });
    expect(events).toEqual([expected, "Partial"]);
  });

  it("flushes a final event that arrives without a trailing newline", async () => {
    const lines = [
      evt({ type: "content_block_delta", delta: { type: "text_delta", text: "Hi" } }),
      // No trailing "\n" — the stop_reason would be dropped without a final flush.
      `data: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } })}`,
    ];
    vi.stubGlobal("window", { fetch: vi.fn().mockResolvedValue(sseResponse(lines)) });
    const onStopReason = vi.fn();
    const onDone = vi.fn();
    await provider().stream(baseReq, { onText: vi.fn(), onStopReason, onDone });
    expect(onStopReason).toHaveBeenCalledWith("end_turn");
    expect(onDone).toHaveBeenCalledWith("Hi");
  });
});
