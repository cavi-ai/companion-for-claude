// The embedding-engine seam (spec 2026-07-09). The indexer takes an injected
// embed fn and keys invalidation on a model string; Embedder pairs the two so
// main.ts can route by settings.embeddingEngine. Pure.

import { builtinModelById, builtinIndexKey } from "./transformers/model";

export type EmbeddingEngine = "builtin" | "ollama" | "custom";

export interface Embedder {
  /** Index key. Ollama: the raw model name. Builtin:
   *  "builtin:<model>". Custom endpoint: "custom:<model>". */
  id: string;
  embed(texts: string[]): Promise<number[][]>;
}

/** The store/index key for the active engine. */
export function embedderId(engine: EmbeddingEngine, ollamaModel: string, builtinModel?: string, customModel?: string): string {
  if (engine === "builtin") return builtinIndexKey(builtinModelById(builtinModel));
  if (engine === "custom") return `custom:${(customModel ?? "").trim() || "default"}`;
  return ollamaModel;
}

export class OllamaEmbedder implements Embedder {
  constructor(
    private model: string,
    private embedFn: (model: string, input: string[]) => Promise<number[][]>,
  ) {}

  get id(): string {
    return this.model;
  }

  embed(texts: string[]): Promise<number[][]> {
    return this.embedFn(this.model, texts);
  }
}
