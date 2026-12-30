import type { ModelCapabilities, ModelInfo, ThinkingMode } from "../models/catalog";

/** Effort level fields of the Models API, in increasing order. */
const EFFORT_FIELDS = ["low", "medium", "high", "xhigh", "max"] as const;

function supported(value: unknown): boolean {
  return typeof value === "object" && value !== null && (value as { supported?: unknown }).supported === true;
}

/** The request fields a model accepts, from the Models API `capabilities` object; undefined when the API reports none. */
export function capabilitiesFromApi(raw: unknown): ModelCapabilities | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const { thinking, effort, server_tools: serverTools } = raw as Record<string, unknown>;
  const thinks = supported(thinking);
  const declared = thinks ? (thinking as { types?: unknown }).types : undefined;
  const types = (typeof declared === "object" && declared !== null ? declared : {}) as Record<string, unknown>;
  const adaptive = supported(types.adaptive);
  const budget = supported(types.enabled);
  const off = supported(types.disabled) ? "disabled" : supported(types.between_tools) ? "between_tools" : undefined;
  const mode: ThinkingMode = adaptive ? (off ? "adaptive" : "always") : budget ? "budget" : "none";
  return {
    // The API reports no sampling field. The models that take a thinking budget, or do not think, take sampling parameters.
    temperature: budget || !thinks,
    thinking: mode,
    ...(mode === "adaptive" && budget ? { alsoSupportsThinkingBudget: true } : {}),
    effortLevels: supported(effort) ? EFFORT_FIELDS.filter((level) => supported((effort as Record<string, unknown>)[level])) : [],
    ...(mode === "adaptive" && off ? { thinkingOff: off } : {}),
    ...(typeof serverTools === "object" && serverTools !== null ? { serverWebSearch: supported((serverTools as Record<string, unknown>).web_search) } : {}),
  };
}

/** A dated snapshot id and its undated name are one model. */
export function undatedModelId(modelId: string): string {
  return modelId.replace(/-\d{8}$/, "");
}

const tokens = (value: unknown): value is number => typeof value === "number" && value > 0;

/** Read a `GET /v1/models` response; entries that are not models, and retired models, are ignored. */
export function parseModelList(json: unknown): ModelInfo[] {
  if (typeof json !== "object" || json === null) return [];
  const data = (json as { data?: unknown }).data;
  if (!Array.isArray(data)) return [];
  const out: ModelInfo[] = [];
  for (const entry of data) {
    if (typeof entry !== "object" || entry === null) continue;
    const { id, type, display_name, created_at, lifecycle, max_input_tokens, max_tokens, capabilities } = entry as Record<string, unknown>;
    if (type !== "model" || typeof id !== "string" || id.trim() === "" || lifecycle === "retired") continue;
    const modelId = id.trim();
    const name = typeof display_name === "string" && display_name.trim() !== "" ? display_name.trim() : modelId;
    const caps = capabilitiesFromApi(capabilities);
    out.push({
      id: modelId,
      label: name,
      ...(typeof created_at === "string" ? { created: created_at } : {}),
      ...(tokens(max_input_tokens) ? { contextWindow: max_input_tokens } : {}),
      ...(tokens(max_tokens) ? { maxOutput: max_tokens } : {}),
      ...(caps ? { capabilities: caps } : {}),
    });
  }
  return out;
}

function createdMs(model: ModelInfo): number {
  const ms = model.created ? Date.parse(model.created) : NaN;
  return Number.isNaN(ms) ? -Infinity : ms;
}

/** Newest release first; models without a release time keep their order at the end. */
export function newestFirst(models: ModelInfo[]): ModelInfo[] {
  return [...models].sort((a, b) => {
    const [first, second] = [createdMs(a), createdMs(b)];
    return first === second ? 0 : second - first;
  });
}
