import { requestUrl } from "obsidian";
import type { StreamHandlers } from "../types";
import { type ApiMessage, type CompletionRequest, type Provider, type ProviderStatus, ProviderError, isAbort, textContent } from "./types";
import { systemWithSchema } from "./schemaPrompt";
import { readStreamBody } from "./streamBody";
import { mergeDetectedModels } from "./localModels";
import { RequestLimitError, withinRequestLimit } from "../models/requestLimit";
import { NO_EMBEDDING_MODEL } from "../semantic/recovery";

const NO_MODEL = "No endpoint model selected. Choose one in the chat model picker or in Companion settings.";

function modelIds(json: unknown): string[] {
  const result = json as { data?: Array<{ id?: string }> } | null;
  return mergeDetectedModels((result?.data ?? []).map((model) => model?.id));
}

/**
 * Provider for any OpenAI-compatible local endpoint — LM Studio, mlx-lm,
 * vLLM, Jan, Ollama's /v1 mode. This is the path to Apple-silicon-optimized
 * models (e.g. via `mlx_lm.server`) without any native code: the webview only
 * ever speaks HTTP to a loopback server.
 */
export class OpenAICompatProvider implements Provider {
  readonly id = "openai-compat" as const;
  readonly label = "Local (OpenAI-compatible)";

  constructor(
    private host: string,
    private defaultModel: string,
    private apiKey: string,
  ) {}

  resolvedEndpoint(): string {
    return this.host;
  }

  /** The /v1 API root — accepts hosts given with or without the /v1 suffix. */
  private base(): string {
    const b = this.host.replace(/\/+$/, "");
    return b.endsWith("/v1") ? b : `${b}/v1`;
  }

  hasCredentials(): boolean {
    return this.host.trim().length > 0;
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = { "content-type": "application/json" };
    if (this.apiKey.trim()) h.authorization = `Bearer ${this.apiKey.trim()}`;
    return h;
  }

  private body(req: CompletionRequest, stream: boolean): string {
    const model = req.model.trim() || this.defaultModel.trim();
    if (!model) throw new ProviderError(NO_MODEL);
    const system = systemWithSchema(req);
    return JSON.stringify({
      model,
      stream,
      ...(req.responseFormat === "json" ? { response_format: { type: "json_object" } } : {}),
      temperature: req.temperature ?? 0.7,
      max_tokens: req.maxTokens,
      messages: [
        ...(system ? [{ role: "system", content: system }] : []),
        // No tool-use translation — flatten any block content to text.
        ...req.messages.map((m: ApiMessage) => ({ role: m.role, content: textContent(m.content) })),
      ],
    });
  }

  async stream(req: CompletionRequest, handlers: StreamHandlers): Promise<void> {
    try {
      const init: RequestInit = {
        method: "POST",
        headers: this.headers(),
        body: this.body(req, true),
      };
      if (req.signal) init.signal = req.signal;
      const res = await window.fetch(`${this.base()}/chat/completions`, init);
      if (!res.ok || !res.body) {
        throw new ProviderError(`Endpoint error ${res.status} at ${this.base()}. Is the server running?`, res.status);
      }
      let buffer = "";
      let full = "";
      const consume = (chunk: string): void => {
        buffer += chunk;
        let nl: number;
        while ((nl = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          if (!line.startsWith("data:")) continue;
          const payload = line.slice(5).trim();
          if (payload === "[DONE]") continue;
          let delta: string | undefined;
          try {
            const parsed = JSON.parse(payload) as { choices?: Array<{ delta?: { content?: string } }> };
            delta = parsed.choices?.[0]?.delta?.content;
          } catch (e) {
            console.debug("Claude Companion: OpenAI-compat SSE frame parse failed", e);
            continue; // keepalive / partial frame — skip
          }
          if (delta) {
            full += delta;
            handlers.onText(delta);
          }
        }
      };
      await readStreamBody(res.body, consume);
      handlers.onDone?.(full);
    } catch (err) {
      if (isAbort(err)) return;
      handlers.onError?.(err instanceof Error ? err : new ProviderError(String(err)));
    }
  }

  async complete(req: CompletionRequest): Promise<string> {
    const res = await requestUrl({
      url: `${this.base()}/chat/completions`,
      method: "POST",
      headers: this.headers(),
      body: this.body(req, false),
      throw: false,
    });
    if (res.status < 200 || res.status >= 300) {
      throw new ProviderError(`Endpoint error ${res.status} at ${this.base()}.`, res.status);
    }
    const data = res.json as { choices?: Array<{ message?: { content?: string } }> };
    return data.choices?.[0]?.message?.content ?? "";
  }

  async test(requiredModel?: string): Promise<ProviderStatus> {
    if (requiredModel === "") return { ok: false, detail: "Enter the model ID listed by your endpoint." };
    try {
      const res = await withinRequestLimit(requestUrl({ url: `${this.base()}/models`, method: "GET", headers: this.headers(), throw: false }));
      if (res.status < 200 || res.status >= 300) {
        return { ok: false, detail: `Endpoint at ${this.base()} answered ${res.status}. Check the host and API key.` };
      }
      const models = modelIds(res.json);
      if (!models.length) return { ok: requiredModel === undefined, detail: "Reachable, but the server reports no models." };
      if (requiredModel !== undefined && !models.includes(requiredModel)) {
        return { ok: false, detail: `Model "${requiredModel}" is not listed by the endpoint. Enter an available model ID.` };
      }
      return { ok: true, detail: `Connected — ${models.length} model(s): ${models.slice(0, 6).join(", ")}${models.length > 6 ? "…" : ""}` };
    } catch (err) {
      return { ok: false, detail: `Endpoint not reachable at ${this.base()}. (${err instanceof Error ? err.message : String(err)})` };
    }
  }

  /** The models the server exposes: none when it cannot be reached; rejects when it does not answer in time. */
  async listModels(): Promise<string[]> {
    try {
      const res = await withinRequestLimit(requestUrl({ url: `${this.base()}/models`, method: "GET", headers: this.headers(), throw: false }));
      if (res.status < 200 || res.status >= 300) return [];
      return modelIds(res.json);
    } catch (e) {
      if (e instanceof RequestLimitError) throw e;
      console.debug("Claude Companion: failed to list OpenAI-compat models", e);
      return [];
    }
  }

  /** Embed via POST /v1/embeddings; one vector per input in order. */
  async embed(model: string, input: string[]): Promise<number[][]> {
    if (input.length === 0) return [];
    if (!model.trim()) throw new ProviderError(NO_EMBEDDING_MODEL);
    const res = await requestUrl({
      url: `${this.base()}/embeddings`,
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({ model, input }),
      throw: false,
    });
    if (res.status < 200 || res.status >= 300) {
      throw new ProviderError(`Embeddings error ${res.status} at ${this.base()} (model "${model}").`, res.status);
    }
    const data = res.json as { data?: Array<{ embedding?: number[] }> };
    const vectors = (data.data ?? []).map((d) => d.embedding ?? []);
    if (vectors.length !== input.length || vectors.some((v) => v.length === 0)) {
      throw new ProviderError(`Endpoint returned no embeddings for model "${model}".`);
    }
    return vectors;
  }
}
