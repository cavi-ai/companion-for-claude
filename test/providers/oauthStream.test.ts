import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { requestUrlMock } = vi.hoisted(() => ({ requestUrlMock: vi.fn() }));
vi.mock("obsidian", async (original) => ({ ...(await original<object>()), requestUrl: requestUrlMock }));

import { AnthropicProvider, type AnthropicProviderOptions } from "../../src/providers/anthropic";
import { RequestNotSentError, type CompletionRequest } from "../../src/providers/types";

const request: CompletionRequest = { system: "sys", messages: [{ role: "user", content: "hi" }], model: "m", maxTokens: 100 };
const event = (value: unknown): string => `data: ${JSON.stringify(value)}\n\n`;
const text = (value: string): string => event({ type: "content_block_delta", delta: { type: "text_delta", text: value } });
const end = event({ type: "message_delta", delta: { stop_reason: "end_turn" } });

const oauth = (options: AnthropicProviderOptions = {}, baseUrl = ""): AnthropicProvider =>
  new AnthropicProvider({ mode: "oauthToken", apiKey: "", oauthToken: "sk-ant-oat-test", baseUrl }, options);

describe("OAuth streaming over an injected transport", () => {
  function chunkedTransport() {
    let opened!: () => void;
    const open = new Promise<void>((resolve) => { opened = resolve; });
    const state = { closed: false, push: (_chunk: string): void => undefined, finish: (): void => undefined };
    const streamTransport: NonNullable<AnthropicProviderOptions["streamTransport"]> = {
      stream: (_url, _headers, _body, signal, onChunk) => new Promise((resolve, reject) => {
        state.push = onChunk;
        state.finish = () => resolve({ status: 200, errorBody: "" });
        signal?.addEventListener("abort", () => {
          state.closed = true;
          reject(new DOMException("Aborted", "AbortError"));
        });
        opened();
      }),
    };
    return { open, state, streamTransport };
  }

  it("delivers each chunk before the transport ends", async () => {
    const { open, state, streamTransport } = chunkedTransport();
    const onText = vi.fn();
    const onDone = vi.fn();
    const turn = oauth({ streamTransport }).stream(request, { onText, onDone });
    await open;
    state.push(text("One "));
    expect(onText.mock.calls).toEqual([["One "]]);
    state.push(text("two"));
    expect(onText.mock.calls).toEqual([["One "], ["two"]]);
    expect(onDone).not.toHaveBeenCalled();
    state.push(end);
    state.finish();
    await turn;
    expect(onDone).toHaveBeenCalledWith("One two");
  });

  it("closes the transport when the signal aborts", async () => {
    const { open, state, streamTransport } = chunkedTransport();
    const controller = new AbortController();
    const onDone = vi.fn();
    const onError = vi.fn();
    const turn = oauth({ streamTransport }).stream({ ...request, signal: controller.signal }, { onText: vi.fn(), onDone, onError });
    await open;
    state.push(text("One"));
    controller.abort();
    await turn;
    expect(state.closed).toBe(true);
    expect(onDone).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });
});

describe("OAuth streaming when the desktop transport fails", () => {
  const tools = [{ name: "note_read", description: "r", input_schema: { type: "object" } }];
  const toolStream = [
    event({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t1", name: "note_read", input: {} } }),
    event({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"path":"A.md"}' } }),
    event({ type: "content_block_stop", index: 0 }),
    event({ type: "message_delta", delta: { stop_reason: "tool_use" } }),
  ].join("");
  type Transport = NonNullable<AnthropicProviderOptions["streamTransport"]>;
  const run = async (stream: Transport["stream"], signal?: AbortSignal) => {
    const handlers = { onText: vi.fn(), onToolUse: vi.fn(), onError: vi.fn(), onDone: vi.fn() };
    await oauth({ streamTransport: { stream } }).stream({ ...request, tools, ...(signal ? { signal } : {}) }, handlers);
    return handlers;
  };
  beforeEach(() => { requestUrlMock.mockReset().mockResolvedValue({ status: 200, text: toolStream, json: {} }); });

  it("sends the turn once through requestUrl when the certificate check prevents sending it, and delivers its tool call", async () => {
    const handlers = await run(() => Promise.reject(new RequestNotSentError(new Error("self-signed certificate in certificate chain"))));
    expect(requestUrlMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(requestUrlMock.mock.calls[0]![0].body)).toMatchObject({ stream: true, tools: [{ name: "note_read" }] });
    expect(handlers.onToolUse).toHaveBeenCalledWith({ type: "tool_use", id: "t1", name: "note_read", input: { path: "A.md" } });
    expect(handlers.onError).not.toHaveBeenCalled();
  });

  it.each<[string, Transport["stream"]]>([
    ["delivery is uncertain", async () => { throw new Error("socket hang up"); }],
    ["the server answered with an HTTP error", async () => ({ status: 429, errorBody: "" })],
  ])("sends no second request when %s", async (_name, stream) => {
    const handlers = await run(stream);
    expect(requestUrlMock).not.toHaveBeenCalled();
    expect(handlers.onError).toHaveBeenCalledTimes(1);
  });

  it("sends no second request after Stop", async () => {
    const controller = new AbortController();
    await run(async () => { controller.abort(); throw new DOMException("Aborted", "AbortError"); }, controller.signal);
    expect(requestUrlMock).not.toHaveBeenCalled();
  });
});

describe("OAuth streaming over the desktop connection", () => {
  let server: Server | undefined;
  beforeEach(() => { requestUrlMock.mockReset(); });
  afterEach(async () => {
    server?.closeAllConnections();
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = undefined;
  });

  async function serve(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<string> {
    const listening = createServer((req, res) => { req.resume(); handler(req, res); });
    server = listening;
    await new Promise<void>((resolve) => listening.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(listening.address() as AddressInfo).port}`;
  }

  it("renders text while the response is open and joins characters split across packets", async () => {
    let response!: ServerResponse;
    let authorization: string | undefined;
    const baseUrl = await serve((req, res) => {
      authorization = req.headers.authorization;
      response = res;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(text("One "));
    });
    const onDone = vi.fn();
    let first!: () => void;
    const firstText = new Promise<void>((resolve) => { first = resolve; });
    const turn = oauth({}, baseUrl).stream(request, { onText: () => first(), onDone });
    await firstText;
    expect(onDone).not.toHaveBeenCalled();
    const bytes = Buffer.from(text("é"));
    const split = bytes.indexOf(0xc3) + 1;
    response.write(bytes.subarray(0, split));
    await new Promise((resolve) => setTimeout(resolve, 20));
    response.write(bytes.subarray(split));
    response.end(end);
    await turn;
    expect(onDone).toHaveBeenCalledWith("One é");
    expect(authorization).toBe("Bearer sk-ant-oat-test");
  });

  it("closes the connection on Stop", async () => {
    let closed!: () => void;
    const connectionClosed = new Promise<void>((resolve) => { closed = resolve; });
    const baseUrl = await serve((_req, res) => {
      res.on("close", closed);
      res.writeHead(200);
      res.write(text("One"));
    });
    const controller = new AbortController();
    const onDone = vi.fn();
    const onError = vi.fn();
    await oauth({}, baseUrl).stream({ ...request, signal: controller.signal }, { onText: () => controller.abort(), onDone, onError });
    await connectionClosed;
    expect(onDone).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it("reports an HTTP error once from a single request", async () => {
    let requests = 0;
    const baseUrl = await serve((_req, res) => {
      requests++;
      res.writeHead(429);
      res.end(JSON.stringify({ error: { message: "slow down" } }));
    });
    const onError = vi.fn();
    await oauth({}, baseUrl).stream(request, { onText: vi.fn(), onError });
    expect(requests).toBe(1);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[0]).toMatchObject({ message: "Anthropic API 429: slow down", status: 429 });
  });

  it("uses requestUrl after the desktop connection is refused", async () => {
    const baseUrl = await serve(() => undefined);
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
    requestUrlMock.mockResolvedValue({ status: 200, text: text("Native path") + end, json: {} });
    const onDone = vi.fn();
    await oauth({}, baseUrl).stream(request, { onText: vi.fn(), onDone });
    expect(requestUrlMock).toHaveBeenCalledTimes(1);
    expect(onDone).toHaveBeenCalledWith("Native path");
  });

  it("does not resend an agent POST accepted before the connection drops without headers", async () => {
    const received = vi.fn();
    const baseUrl = await serve((req, res) => {
      req.on("end", () => {
        received(req.method);
        res.destroy();
      });
    });
    const onError = vi.fn();
    await oauth({}, baseUrl).stream({ ...request, tools: [] }, { onText: vi.fn(), onError });
    expect(received).toHaveBeenCalledExactlyOnceWith("POST");
    expect(onError).toHaveBeenCalledTimes(1);
    expect(requestUrlMock).not.toHaveBeenCalled();
  });

  it("does not replay a chat POST after headers arrive but before any text", async () => {
    const baseUrl = await serve((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(": heartbeat\n\n", () => res.destroy());
    });
    const onText = vi.fn();
    const onError = vi.fn();
    await oauth({}, baseUrl).stream(request, { onText, onError });
    expect(onText).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: "aborted" }));
    expect(requestUrlMock).not.toHaveBeenCalled();
  });

  it.each([
    ["an error event", (res: ServerResponse) => res.write(event({ type: "error", error: { message: "overloaded" } })), /overloaded/],
    ["a dropped connection", (res: ServerResponse) => res.destroy(), /aborted|hang up|reset/i],
  ])("surfaces %s after partial text", async (_name, fail, message) => {
    let response!: ServerResponse;
    const baseUrl = await serve((_req, res) => {
      response = res;
      res.writeHead(200);
      res.write(text("Partial"));
    });
    const onError = vi.fn();
    await oauth({}, baseUrl).stream(request, { onText: () => { fail(response); }, onError });
    expect(onError).toHaveBeenCalledTimes(1);
    expect((onError.mock.calls[0]?.[0] as Error).message).toMatch(message);
  });
});
