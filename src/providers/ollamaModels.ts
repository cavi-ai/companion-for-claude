// Model source over an Ollama server: the models it has pulled.

import type { ModelSource } from "../models/catalog";

export function ollamaModelSource(host: () => string, list: () => Promise<string[]>): ModelSource {
  const scope = (): string => `local|${host().trim()}`;
  return { live: true, identity: scope, scope, list: async () => (await list()).map((id) => ({ id, label: id })) };
}
