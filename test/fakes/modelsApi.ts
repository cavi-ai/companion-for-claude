import { newestFirst, parseModelList, undatedModelId } from "../../src/claude/modelList";
import { ModelCatalog, type ModelCapabilities } from "../../src/models/catalog";

type ThinkingType = "adaptive" | "between_tools" | "disabled" | "enabled";

const EFFORT = ["low", "medium", "high", "xhigh", "max"] as const;
const ALL: readonly string[] = EFFORT;
const NO_XHIGH: readonly string[] = ["low", "medium", "high", "max"];
const flag = (supported: boolean): { supported: boolean } => ({ supported });

/** One `GET /v1/models` entry: the thinking types and effort levels the model accepts, and its token limits. */
export function apiModel(id: string, name: string, thinking: ThinkingType[], effort: readonly string[], maxInput = 1_000_000, maxOutput = 128_000): Record<string, unknown> {
  return {
    type: "model",
    id,
    display_name: name,
    created_at: "2026-01-01T00:00:00Z",
    lifecycle: "active",
    max_input_tokens: maxInput,
    max_tokens: maxOutput,
    capabilities: {
      thinking: {
        supported: thinking.length > 0,
        types: {
          adaptive: flag(thinking.includes("adaptive")),
          between_tools: flag(thinking.includes("between_tools")),
          disabled: flag(thinking.includes("disabled")),
          enabled: flag(thinking.includes("enabled")),
        },
      },
      effort: { supported: effort.length > 0, ...Object.fromEntries(EFFORT.map((level) => [level, flag(effort.includes(level))])) },
    },
  };
}

export const MODELS_API_RESPONSE = {
  data: [
    apiModel("claude-fable-5-2", "Claude Fable 5.2", ["adaptive"], ALL),
    apiModel("claude-fable-5-1", "Claude Fable 5.1", ["adaptive"], ALL),
    apiModel("claude-fable-5", "Claude Fable 5", ["adaptive"], ALL),
    apiModel("claude-opus-5-6", "Claude Opus 5.6", ["adaptive"], ALL),
    apiModel("claude-opus-5-5", "Claude Opus 5.5", ["adaptive"], ALL),
    apiModel("claude-opus-5", "Claude Opus 5", ["adaptive", "disabled"], ALL),
    apiModel("claude-opus-4-8", "Claude Opus 4.8", ["adaptive", "disabled"], ALL),
    apiModel("claude-opus-4-7", "Claude Opus 4.7", ["adaptive", "disabled"], ALL),
    apiModel("claude-opus-4-6", "Claude Opus 4.6", ["adaptive", "enabled", "disabled"], NO_XHIGH),
    apiModel("claude-sonnet-5-6", "Claude Sonnet 5.6", ["adaptive"], ALL),
    apiModel("claude-sonnet-5-5", "Claude Sonnet 5.5", ["adaptive", "between_tools"], ALL),
    apiModel("claude-sonnet-5", "Claude Sonnet 5", ["adaptive", "disabled"], ALL),
    apiModel("claude-sonnet-4-6", "Claude Sonnet 4.6", ["adaptive", "enabled", "disabled"], NO_XHIGH),
    apiModel("claude-sonnet-4-5", "Claude Sonnet 4.5", ["enabled", "disabled"], [], 200_000, 64_000),
    apiModel("claude-haiku-5-5", "Claude Haiku 5.5", ["adaptive", "disabled"], ALL),
    apiModel("claude-haiku-4-5-20251001", "Claude Haiku 4.5", ["enabled", "disabled"], [], 200_000, 64_000),
  ],
  has_more: false,
  first_id: "claude-fable-5-2",
  last_id: "claude-haiku-4-5-20251001",
};

const ENDPOINT = "https://api.anthropic.com";

/** A catalog that already holds MODELS_API_RESPONSE on this device and has no credential to ask with. */
export function reportedCatalog(): ModelCatalog {
  return new ModelCatalog({
    source: { identity: () => null, scope: () => ENDPOINT, list: async () => [], canonicalId: undatedModelId },
    store: { load: () => ({ scope: ENDPOINT, models: parseModelList(MODELS_API_RESPONSE) }), save: () => {} },
  });
}

/** A catalog over one Models API fetch, keyed by `identity`. */
export function catalogOver(identity: () => string | null, fetch: () => Promise<unknown>): ModelCatalog {
  return new ModelCatalog({
    source: { identity, scope: identity, list: async () => newestFirst(parseModelList(await fetch())), canonicalId: undatedModelId },
  });
}

const reported = reportedCatalog();

/** The request fields MODELS_API_RESPONSE reports for a model. */
export const capsOf = (modelId: string): ModelCapabilities => reported.capabilities(modelId);
