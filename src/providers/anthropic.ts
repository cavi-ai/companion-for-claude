import { Platform, requestUrl } from "obsidian";
import type { RefusalDetails, StreamHandlers } from "../types";
import { MessageAccumulator, refusalDetails } from "../claude/messageAccumulator";
import { parseSseChunk, extractApiError, type SseParseResult } from "../claude/sse";
import { withCacheControl } from "../claude/cache";
import { effortWithThinkingOff, UNREPORTED, type ModelCapabilities } from "../models/catalog";
import { withinRequestLimit } from "../models/requestLimit";
import { type CompletionRequest, type Provider, type ProviderStatus, type ServerToolName, ProviderError, RequestNotSentError, isAbort } from "./types";
import { RefusalError } from "./refusal";
import { systemWithSchema } from "./schemaPrompt";
import { readStreamBody } from "./streamBody";
import type { StreamTransport } from "./nodeStream";
import { anthropicBatches } from "./anthropicBatches";
import type { BatchCapability } from "./batches";
import { sanitizeEndpointForDisplay } from "./endpointPolicy";
import { type AuthInputs, type AuthMode, type ResolvedAuth, resolveAuth, resolveAuthBaseUrl, authHeaders, messagesUrl, modelsUrl, buildSystem } from "./auth";

/** The API accepts `thinking.display: "updates"` only with this beta. */
const PROGRESS_NOTES_BETA = "thinking-display-updates-2026-08-18";

/**
 * The web tools the API runs. Direct calls only: that works on every model that has the tools and starts
 * no code execution container. Fetched pages are cited only when asked for.
 */
const SERVER_TOOLS: Record<ServerToolName, object> = {
  web_search: { type: "web_search_20260318", name: "web_search", allowed_callers: ["direct"] },
  web_fetch: { type: "web_fetch_20260318", name: "web_fetch", allowed_callers: ["direct"], citations: { enabled: true } },
};

export interface AnthropicConsentIdentity {
  /** Auth mode and credential shape affect which external account receives the request. */
  authMode: AuthMode;
  credentialAvailable: boolean;
  credentialScheme?: ResolvedAuth["scheme"];
  isOAuth: boolean;
  /** Exact normalized base URL snapshot that this provider would call. */
  endpoint: string;
}

function compatibleToolSchema(inputSchema: Record<string, unknown>): Record<string, unknown> {
  const { oneOf: _oneOf, allOf: _allOf, anyOf: _anyOf, ...compatible } = inputSchema;
  return compatible;
}

/** The thinking field the model accepts for this request; undefined leaves it out. Utility calls ask for `disabled` on every model. */
function acceptedThinking(requested: CompletionRequest["thinking"], caps: ModelCapabilities): CompletionRequest["thinking"] {
  if (!requested) return undefined;
  if (requested.type === "disabled" || requested.type === "between_tools") {
    if (caps.thinking === "adaptive" && caps.thinkingOff) return { type: caps.thinkingOff };
    return caps.thinking === "budget" ? { type: "disabled" } : undefined;
  }
  if (requested.type === "enabled") return caps.thinking === "budget" || caps.alsoSupportsThinkingBudget ? requested : undefined;
  return caps.thinking === "adaptive" || caps.thinking === "always" ? requested : undefined;
}

/**
 * Serialize a request for the Messages API. Exported (pure) so the wire shape —
 * tools, content blocks, cache_control placement — is unit-testable.
 * `caps` are the optional fields the model accepts; without them only required fields are sent.
 */
export function buildRequestBody(req: CompletionRequest, stream: boolean, auth: ResolvedAuth, caps: ModelCapabilities = UNREPORTED): string {
  return JSON.stringify({ ...requestParams(req, auth, caps), stream });
}

/** The Messages API parameters of a request, without the transport's `stream`. */
function requestParams(req: CompletionRequest, auth: ResolvedAuth, caps: ModelCapabilities): Record<string, unknown> {
  // Cache breakpoints: system + tools + latest-user-message prefix (claude/cache.ts).
  const cached = withCacheControl({
    // OAuth tokens require the Claude Code identity as the first system block.
    system: buildSystem(auth, systemWithSchema(req)),
    ...(req.tools
      ? {
          tools: [
            ...(req.serverTools ?? []).map((name) => SERVER_TOOLS[name]),
            ...req.tools.map((tool) => ({
              ...tool,
              input_schema: compatibleToolSchema(tool.input_schema),
            })),
          ],
        }
      : {}),
    messages: req.messages,
  });
  const payload: Record<string, unknown> = {
    model: req.model,
    max_tokens: req.maxTokens,
    system: cached.system,
    messages: cached.messages,
  };
  if (cached.tools) payload.tools = cached.tools;
  // Model-aware fields (set by chatControls.shapeRequest); omit when absent so
  // we never send a parameter the active model would 400 on.
  // Enforce model constraints at the wire boundary too. Utility/research calls
  // do not pass through chatControls and may still request deterministic
  // sampling; current Anthropic models reject that field with HTTP 400.
  if (req.temperature !== undefined && caps.temperature) {
    payload.temperature = req.temperature;
  }
  const thinking = acceptedThinking(req.thinking, caps);
  if (thinking) {
    payload.thinking = req.thinkingDisplay && thinking.type === "adaptive" ? { ...thinking, display: req.thinkingDisplay } : thinking;
  }
  const effort = req.outputConfig?.effort;
  if (effort && caps.effortLevels.includes(effort)) {
    const off = thinking?.type === "disabled" || thinking?.type === "between_tools";
    payload.output_config = { effort: off ? effortWithThinkingOff(caps, effort) : effort };
  }
  return payload;
}

interface BufferedMessage {
  content?: Array<{ type: string; text?: string }>;
  stop_reason?: string | null;
  stop_details?: Partial<RefusalDetails> | null;
}

/** The text of a buffered message; throws when the model declined. */
function messageText(message: BufferedMessage): string {
  if (message.stop_reason === "refusal") throw new RefusalError(refusalDetails(message.stop_details));
  return (message.content ?? [])
    .filter((b) => b.type === "text")
    .map((b) => b.text ?? "")
    .join("");
}

const NO_MODEL = "No Claude model selected. Choose one in the chat model picker or in Companion settings.";

export interface AnthropicProviderOptions {
  /** The optional request fields a model accepts, as the model catalog holds them. */
  capabilities?: (modelId: string) => ModelCapabilities;
  /** Discover the request fields before sending a completion. */
  refreshModelCatalog?: () => Promise<unknown> | undefined;
  /** The model the connection test sends its ping to; without one the test lists the models. */
  testModel?: () => string;
  /** Streams OAuth turns; defaults to the Node transport on desktop. */
  streamTransport?: StreamTransport;
}

export class AnthropicProvider implements Provider {
  readonly id = "anthropic" as const;
  readonly label = "Claude (Anthropic API)";
  readonly supportsTools = true;

  constructor(private authInputs: AuthInputs, private options: AnthropicProviderOptions = {}) {}

  /** Resolve the active credential/headers/URL, or null if none is configured. */
  private auth(): ResolvedAuth | null {
    return resolveAuth(this.authInputs);
  }

  hasCredentials(): boolean {
    return this.auth() !== null;
  }

  /** Exact base URL snapshot used by this provider's resolved auth mode. */
  resolvedEndpoint(): string {
    return resolveAuthBaseUrl(this.authInputs);
  }

  /** Non-secret identity fields used to scope one-session fallback consent. */
  consentIdentity(): AnthropicConsentIdentity {
    const auth = this.auth();
    return {
      authMode: this.authInputs.mode,
      credentialAvailable: auth !== null,
      ...(auth ? { credentialScheme: auth.scheme } : {}),
      isOAuth: auth?.isOAuth ?? false,
      endpoint: this.resolvedEndpoint(),
    };
  }

  /** True when the active credential is a subscription OAuth token (metered usage). */
  isOAuth(): boolean {
    return this.auth()?.isOAuth ?? false;
  }

  private headers(auth: ResolvedAuth): Record<string, string> {
    return authHeaders(auth);
  }

  /** Request headers for a completion: the credential's own, plus the beta its body needs. */
  private requestHeaders(req: CompletionRequest, auth: ResolvedAuth): Record<string, string> {
    const headers = this.headers(auth);
    if (req.thinkingDisplay !== "updates" || acceptedThinking(req.thinking, this.modelCapabilities(req))?.type !== "adaptive") return headers;
    return { ...headers, "anthropic-beta": [headers["anthropic-beta"], PROGRESS_NOTES_BETA].filter(Boolean).join(",") };
  }

  private modelCapabilities(req: CompletionRequest): ModelCapabilities {
    return req.modelCapabilities ?? this.options.capabilities?.(req.model) ?? UNREPORTED;
  }

  /** The transport for OAuth turns, or null where only the buffered requestUrl path exists (mobile). */
  private async oauthTransport(): Promise<StreamTransport | null> {
    if (this.options.streamTransport) return this.options.streamTransport;
    return Platform.isDesktop ? (await import("./nodeStream")).nodeStreamTransport : null;
  }

  /**
   * Stream an OAuth turn over the desktop transport. Use the native request path
   * when the transport is unavailable or could not send the POST.
   */
  private async streamOverTransport(req: CompletionRequest, auth: ResolvedAuth, consume: (chunk: string) => void): Promise<boolean> {
    const transport = await this.oauthTransport();
    if (!transport) return false;
    try {
      const { status, errorBody } = await transport.stream(messagesUrl(auth), this.requestHeaders(req, auth), this.body(req, true, auth), req.signal, consume);
      if (status < 200 || status >= 300) throw new ProviderError(extractApiError(errorBody, status), status);
      return true;
    } catch (error) {
      if (error instanceof RequestNotSentError && !req.signal?.aborted) return false;
      throw error;
    }
  }

  private body(req: CompletionRequest, stream: boolean, auth: ResolvedAuth): string {
    return buildRequestBody(req, stream, auth, this.modelCapabilities(req));
  }

  async stream(req: CompletionRequest, handlers: StreamHandlers): Promise<void> {
    const auth = this.auth();
    if (!auth) {
      handlers.onError?.(new ProviderError("No Anthropic credential set. Add an API key or OAuth token in Companion for Claude settings."));
      return;
    }
    if (!req.model.trim()) {
      handlers.onError?.(new ProviderError(NO_MODEL));
      return;
    }
    let emitted = false;
    try {
      if (req.signal?.aborted) return;
      await this.options.refreshModelCatalog?.();
      if (req.signal?.aborted) return;
      let buffer = "";
      let full = "";
      const accumulator = new MessageAccumulator(req.messages);
      const apply = (r: SseParseResult): void => {
        if (r.error) throw new ProviderError(r.error);
        if (req.thinkingDisplay === "updates") {
          for (const note of r.thinkingBlocks) handlers.onProgress?.(note);
        } else if (r.thinking) handlers.onThinking?.(r.thinking);
        if (r.text) {
          full += r.text;
          emitted = true;
          handlers.onText(r.text);
        }
        for (const step of r.serverTools) handlers.onServerTool?.(step);
        for (const block of r.toolUses) handlers.onToolUse?.(block);
        if (r.usage) handlers.onUsage?.(r.usage);
      };

      const consume = (chunk: string): void => {
        buffer += chunk;
        // One line at a time, so text, notes and tool steps reach the handlers in the order they were sent.
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) apply(parseSseChunk(`${line}\n`, accumulator));
      };

      // Browser fetch can reject or strip subscription OAuth auth, so OAuth turns
      // use Node's client on desktop, and Obsidian's native request path on mobile
      // or when Node's client reaches no server.
      if (auth.isOAuth && (await this.streamOverTransport(req, auth, consume))) {
        if (req.signal?.aborted) return;
      } else if (auth.isOAuth) {
        if (req.signal?.aborted) return;
        // requestUrl buffers the response; it is fed through the same SSE
        // parser so agent tool calls and stop reasons retain their semantics.
        const res = await requestUrl({
          url: messagesUrl(auth),
          method: "POST",
          headers: this.requestHeaders(req, auth),
          body: this.body(req, true, auth),
          throw: false,
        });
        if (res.status < 200 || res.status >= 300) {
          throw new ProviderError(extractApiError(res.text, res.status), res.status);
        }
        if (req.signal?.aborted) return;
        consume(res.text);
      } else {
        const init: RequestInit = {
          method: "POST",
          headers: this.requestHeaders(req, auth),
          body: this.body(req, true, auth),
        };
        if (req.signal) init.signal = req.signal;
        const res = await window.fetch(messagesUrl(auth), init);
        if (!res.ok || !res.body) {
          const text = await res.text().catch(() => "");
          // Only an HTTP error carries its status; a bodyless success may still be answered buffered.
          throw new ProviderError(extractApiError(text, res.status), res.ok ? undefined : res.status);
        }
        await readStreamBody(res.body, consume);
      }
      // Flush a final complete event that arrived in the last chunk without a
      // trailing newline (otherwise its stop_reason/usage would be dropped).
      if (buffer.trim().length > 0) apply(parseSseChunk(buffer + "\n", accumulator));
      const message = accumulator.message();
      const { stopReason, stopDetails } = message;
      if (stopReason === "max_tokens") handlers.onTruncated?.();
      if (stopDetails) handlers.onRefusal?.(stopDetails);
      handlers.onMessage?.(message);
      if (stopReason) handlers.onStopReason?.(stopReason);
      handlers.onDone?.(full);
    } catch (err) {
      if (req.signal?.aborted || isAbort(err)) return;
      // Surface the error instead of silently degrading when a buffered fallback
      // can't safely replace what streamed: agent turns own their retry semantics
      // (tool_use blocks can't ride a buffered reply), and once any text has been
      // emitted, replaying the full reply would duplicate it in the UI. An HTTP
      // error is the API's answer. OAuth already chose its transport above;
      // replaying a failed POST here could repeat work accepted by the endpoint.
      if (auth.isOAuth || req.tools || emitted || (err instanceof ProviderError && err.status !== undefined)) {
        handlers.onError?.(err instanceof Error ? err : new ProviderError(String(err)));
        return;
      }
      try {
        const full = await this.complete(req);
        handlers.onText(full);
        handlers.onDone?.(full);
      } catch (err2) {
        if (err2 instanceof RefusalError) {
          handlers.onRefusal?.(err2.refusal);
          handlers.onStopReason?.("refusal");
          handlers.onDone?.("");
          return;
        }
        handlers.onError?.(err2 instanceof Error ? err2 : new ProviderError(String(err2)));
      }
    }
  }

  async complete(req: CompletionRequest): Promise<string> {
    const auth = this.auth();
    if (!auth) throw new ProviderError("No Anthropic credential set.");
    if (!req.model.trim()) throw new ProviderError(NO_MODEL);
    req.signal?.throwIfAborted();
    await this.options.refreshModelCatalog?.();
    req.signal?.throwIfAborted();
    const res = await requestUrl({ url: messagesUrl(auth), method: "POST", headers: this.requestHeaders(req, auth), body: this.body(req, false, auth), throw: false });
    if (res.status < 200 || res.status >= 300) {
      throw new ProviderError(extractApiError(res.text, res.status), res.status);
    }
    return messageText(res.json as BufferedMessage);
  }

  /** Metered credentials only: the batch price does not apply to a subscription token. */
  get batches(): BatchCapability | undefined {
    const auth = this.auth();
    if (!auth || auth.isOAuth) return undefined;
    let listed: Promise<void> | undefined;
    return anthropicBatches({
      scope: sanitizeEndpointForDisplay(auth.baseUrl),
      send: async (method, path, body) => {
        const res = await requestUrl({ url: `${auth.baseUrl}${path}`, method, headers: this.headers(auth), ...(body === undefined ? {} : { body }), throw: false });
        if (res.status < 200 || res.status >= 300) throw new ProviderError(extractApiError(res.text, res.status), res.status);
        return res.text;
      },
      params: async (req) => {
        await (listed ??= Promise.resolve(this.options.refreshModelCatalog?.()).then(() => undefined));
        return requestParams(req, auth, this.modelCapabilities(req));
      },
      replyText: (message) => messageText(message as BufferedMessage),
    });
  }

  /** Changes whenever the active credential or endpoint changes; compare only, never log. Null when no credential is set. */
  modelsIdentity(): string | null {
    const auth = this.auth();
    return auth ? `${auth.scheme}|${auth.baseUrl}|${auth.credential}` : null;
  }

  /** The endpoint the model list comes from, without the credential. Null when no credential is set. */
  modelsScope(): string | null {
    return this.auth()?.baseUrl ?? null;
  }

  /** Raw `GET /v1/models` body through the same auth and HTTP path as chat. */
  async listModels(): Promise<unknown> {
    const auth = this.auth();
    if (!auth) throw new ProviderError("No Anthropic credential set.");
    const res = await withinRequestLimit(requestUrl({ url: modelsUrl(auth), method: "GET", headers: this.headers(auth), throw: false }));
    if (res.status < 200 || res.status >= 300) throw new ProviderError(extractApiError(res.text, res.status), res.status);
    return res.json;
  }

  async test(): Promise<ProviderStatus> {
    const auth = this.auth();
    if (!auth) return { ok: false, detail: "No credential set — add an API key or OAuth token." };
    const how = auth.isOAuth ? "OAuth token" : "API key";
    const billing = auth.isOAuth ? " (usage bills to your subscription)" : "";
    const model = this.options.testModel?.().trim();
    if (!model) {
      // Without a chosen model, the model list proves the credential.
      try {
        await this.listModels();
        return { ok: true, detail: `Connected — ${how} works${billing}. Choose a model to start chatting.` };
      } catch (err) {
        const noList = err instanceof ProviderError && (err.status === 404 || err.status === 405);
        const detail = err instanceof Error ? err.message : String(err);
        return { ok: false, detail: noList ? `This endpoint does not list its models. Enter a custom model id, then test again. (${detail})` : detail };
      }
    }
    try {
      // Minimal 1-token ping to the selected model.
      const res = await withinRequestLimit(requestUrl({
        url: messagesUrl(auth),
        method: "POST",
        headers: this.headers(auth),
        // Exercise the same serializer as chat. This is significant for OAuth:
        // its required Claude Code identity must be present in both the test
        // request and the real conversation request.
        body: this.body(
          {
            system: "",
            model,
            maxTokens: 1,
            messages: [{ role: "user", content: "ping" }],
          },
          false,
          auth,
        ),
        throw: false,
      }));
      if (res.status >= 200 && res.status < 300) return { ok: true, detail: `Connected — ${how} works${billing}.` };
      return { ok: false, detail: extractApiError(res.text, res.status) };
    } catch (err) {
      return { ok: false, detail: err instanceof Error ? err.message : String(err) };
    }
  }
}
