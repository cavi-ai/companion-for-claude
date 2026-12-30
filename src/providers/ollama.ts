import { requestUrl } from "obsidian";
import type { StreamHandlers } from "../types";
import { type CompletionRequest, type Provider, type ProviderStatus, ProviderError, isAbort } from "./types";
import { readStreamBody } from "./streamBody";
import { parseOllamaLine, type OllamaToolCall } from "./ollamaParse";
import { buildOllamaRequestBody } from "./ollamaBody";
import { RequestLimitError, withinRequestLimit } from "../models/requestLimit";
import { NO_EMBEDDING_MODEL } from "../semantic/recovery";
import { mergeDetectedModels, ollamaHostKey, ollamaKey, supportsOllamaChat } from "./localModels";

const NO_MODEL = "No Ollama model selected. Choose one in the chat model picker or in Companion settings.";

/**
 * How long a failed capability probe is remembered before retrying. Short
 * enough that starting Ollama recovers without a plugin reload, long enough
 * that a burst of UI checks doesn't hammer an unreachable server.
 */
const NEGATIVE_CAP_TTL_MS = 30_000;

/**
 * Local model provider speaking the Ollama HTTP API (http://localhost:11434).
 * Used for cheap/bulk "utility" work — summaries, tagging, ingestion — so
 * Anthropic tokens are reserved for high-level reasoning.
 */
export class OllamaProvider implements Provider {
  readonly id = "ollama" as const;
  readonly label = "Local (Ollama)";
  // Ollama's /api/chat supports function tools natively on tool-capable models;
  // on others the tools key is ignored and the turn degrades to plain chat.
  readonly supportsTools = true;

  constructor(
    private host: string,
    private defaultModel: string,
  ) {}

  private base(): string {
    return ollamaHostKey(this.host);
  }

  resolvedEndpoint(): string {
    return this.host;
  }

  hasCredentials(): boolean {
    return this.base().length > 0;
  }

  private body(req: CompletionRequest): string {
    const model = req.model.trim() || this.defaultModel.trim();
    if (!model) throw new ProviderError(NO_MODEL);
    return buildOllamaRequestBody(req, model);
  }

  async stream(req: CompletionRequest, handlers: StreamHandlers): Promise<void> {
    try {
      const init: RequestInit = {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: this.body(req),
      };
      if (req.signal) init.signal = req.signal;
      const res = await window.fetch(`${this.base()}/api/chat`, init);
      if (!res.ok || !res.body) {
        throw new ProviderError(`Ollama error ${res.status}. Is \`ollama serve\` running at ${this.base()}?`, res.status);
      }
      let buffer = "";
      let full = "";
      const toolCalls: OllamaToolCall[] = [];
      let usage: { promptEvalCount?: number; evalCount?: number } = {};
      const consume = (chunk: string): void => {
        buffer += chunk;
        let nl: number;
        while ((nl = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, nl);
          buffer = buffer.slice(nl + 1);
          const { text, error, toolCalls: chunkCalls, promptEvalCount, evalCount } = parseOllamaLine(line);
          if (error) throw new ProviderError(error);
          if (text) {
            full += text;
            handlers.onText(text);
          }
          if (chunkCalls) toolCalls.push(...chunkCalls);
          if (promptEvalCount !== undefined || evalCount !== undefined) {
            usage = {
              ...(promptEvalCount !== undefined ? { promptEvalCount } : {}),
              ...(evalCount !== undefined ? { evalCount } : {}),
            };
          }
        }
      };
      await readStreamBody(res.body, consume);
      // Report local token counts so the usage bar isn't blank for Ollama turns
      // (there's no cost, but context/throughput are still useful).
      if (usage.promptEvalCount !== undefined || usage.evalCount !== undefined) {
        handlers.onUsage?.({
          ...(usage.promptEvalCount !== undefined ? { input_tokens: usage.promptEvalCount } : {}),
          ...(usage.evalCount !== undefined ? { output_tokens: usage.evalCount } : {}),
        });
      }
      // Tool calls arrive complete in the final chunks; emit after the stream
      // ends (the agent loop collects them before its own stop handling).
      toolCalls.forEach((call, i) => {
        handlers.onToolUse?.({ type: "tool_use", id: `ollama-tc-${i}`, name: call.name, input: call.input });
      });
      if (toolCalls.length > 0) handlers.onStopReason?.("tool_use");
      handlers.onDone?.(full);
    } catch (err) {
      if (isAbort(err)) return;
      handlers.onError?.(err instanceof Error ? err : new ProviderError(String(err)));
    }
  }

  async complete(req: CompletionRequest): Promise<string> {
    const res = await requestUrl({
      url: `${this.base()}/api/chat`,
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...JSON.parse(this.body(req)), stream: false }),
      throw: false,
    });
    if (res.status < 200 || res.status >= 300) {
      throw new ProviderError(`Ollama error ${res.status} at ${this.base()}.`, res.status);
    }
    const data = res.json as { message?: { content?: string } };
    return data.message?.content ?? "";
  }

  async test(requiredModel?: string): Promise<ProviderStatus> {
    try {
      const res = await withinRequestLimit(requestUrl({ url: `${this.base()}/api/tags`, method: "GET", throw: false }));
      if (res.status < 200 || res.status >= 300) {
        return { ok: false, detail: `Ollama not reachable at ${this.base()} (status ${res.status}).` };
      }
      const data = res.json as { models?: Array<{ name: string }> };
      const names = mergeDetectedModels((data.models ?? []).map((m) => m?.name), "", ollamaKey);
      if (names.length === 0) return { ok: requiredModel === undefined, detail: `Reachable, but no models pulled. Pull one with: ollama pull ${requiredModel || "<model>"}` };
      if (requiredModel !== undefined) {
        if (!requiredModel.trim()) return { ok: false, detail: NO_MODEL };
        if (!names.some((name) => ollamaKey(name) === ollamaKey(requiredModel))) {
          return { ok: false, detail: `Ollama model "${requiredModel}" is not installed. Pull it or use Detect models.` };
        }
        if (!supportsOllamaChat(await this.capabilities(requiredModel))) {
          return { ok: false, detail: "This Ollama model only generates embeddings. Select a chat model." };
        }
      }
      return { ok: true, detail: `Connected — ${names.length} model(s): ${names.slice(0, 6).join(", ")}${names.length > 6 ? "…" : ""}` };
    } catch (err) {
      return { ok: false, detail: `Ollama not reachable at ${this.base()}. Is it running? (${err instanceof Error ? err.message : String(err)})` };
    }
  }

  /** The models the server has pulled: none when it cannot be reached; rejects when it does not answer in time. */
  async listModels(): Promise<string[]> {
    try {
      const res = await withinRequestLimit(requestUrl({ url: `${this.base()}/api/tags`, method: "GET", throw: false }));
      if (res.status < 200 || res.status >= 300) return [];
      const data = res.json as { models?: Array<{ name: string }> };
      return mergeDetectedModels((data.models ?? []).map((m) => m?.name), "", ollamaKey);
    } catch (e) {
      if (e instanceof RequestLimitError) throw e;
      console.debug("Claude Companion: failed to list Ollama models", e);
      return [];
    }
  }

  async listChatModels(): Promise<string[]> {
    const models = await this.listModels();
    const caps = await Promise.all(models.map((id) => this.capabilities(id)));
    return models.filter((_id, i) => supportsOllamaChat(caps[i]!));
  }

  /**
   * Model capability flags from /api/show ("tools", "thinking", "vision", …),
   * cached per model. A successful lookup is cached for the process; a failed
   * one is cached only briefly (NEGATIVE_CAP_TTL_MS) so a transient outage does
   * not permanently disable agent/reasoning mode. Empty array means "unknown".
   */
  private capsCache = new Map<string, string[]>();
  private capsFailedAt = new Map<string, number>();

  async capabilities(model: string): Promise<readonly string[]> {
    const key = model.trim() || this.defaultModel.trim();
    if (!key) return [];
    const cached = this.capsCache.get(key);
    if (cached) return cached;
    const failedAt = this.capsFailedAt.get(key);
    if (failedAt !== undefined && Date.now() - failedAt < NEGATIVE_CAP_TTL_MS) return [];
    let caps: string[] = [];
    let ok = false;
    try {
      const res = await withinRequestLimit(requestUrl({ url: `${this.base()}/api/show`, method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: key }), throw: false }));
      if (res.status >= 200 && res.status < 300) {
        const data = res.json as { capabilities?: unknown };
        if (Array.isArray(data.capabilities)) {
          caps = data.capabilities.filter((c): c is string => typeof c === "string");
          ok = true;
        }
      }
    } catch (e) {
      console.debug("Claude Companion: Ollama capabilities check unreachable", e);
    }
    if (ok) {
      this.capsCache.set(key, caps);
      this.capsFailedAt.delete(key);
    } else {
      // Remember the miss only briefly, then let the next call retry.
      this.capsFailedAt.set(key, Date.now());
    }
    return caps;
  }

  /**
   * Embed one or more texts with the given embedding model.
   * Uses Ollama's /api/embed; returns one vector per input in order. Throws
   * ProviderError on failure so the indexer can surface a clear message.
   */
  async embed(model: string, input: string[]): Promise<number[][]> {
    if (input.length === 0) return [];
    if (!model.trim()) throw new ProviderError(NO_EMBEDDING_MODEL);
    const res = await requestUrl({
      url: `${this.base()}/api/embed`,
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model, input }),
      throw: false,
    });
    if (res.status < 200 || res.status >= 300) {
      throw new ProviderError(
        `Ollama embeddings error ${res.status} at ${this.base()} (model "${model}"). ` +
          `Pull it with: ollama pull ${model}`,
        res.status,
      );
    }
    const data = res.json as { embeddings?: number[][] };
    if (!data.embeddings || data.embeddings.length !== input.length) {
      throw new ProviderError(`Ollama returned no embeddings for model "${model}".`);
    }
    return data.embeddings;
  }
}
