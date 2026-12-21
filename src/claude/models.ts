import type { ClaudeModel } from "../types";

// Curated default list. Users can always type a custom model id in settings,
// which takes precedence over this list. Keep these in sync with the public
// Anthropic Messages API model identifiers.
export const CLAUDE_MODELS: ClaudeModel[] = [
  {
    id: "claude-opus-5-6",
    label: "Claude Opus 5.6",
    hint: "Current Opus — deep reasoning and agentic work",
  },
  {
    id: "claude-opus-5-5",
    label: "Claude Opus 5.5",
    hint: "Earlier Opus generation — deep reasoning and agentic work",
  },
  {
    id: "claude-opus-4-8",
    label: "Claude Opus 4.8",
    hint: "Earlier Opus generation — deep reasoning",
  },
  {
    id: "claude-opus-4-6",
    label: "Claude Opus 4.6",
    hint: "Earlier Opus generation — adjustable thinking and effort",
  },
  {
    id: "claude-sonnet-5-6",
    label: "Claude Sonnet 5.6",
    hint: "Balanced default — fast and strong",
  },
  {
    id: "claude-sonnet-5-5",
    label: "Claude Sonnet 5.5",
    hint: "Earlier Sonnet generation — fast and strong",
  },
  {
    id: "claude-haiku-4-5-20251001",
    label: "Claude Haiku 4.5",
    hint: "Fastest / cheapest — quick edits and Q&A",
  },
  {
    id: "claude-fable-5-2",
    label: "Claude Fable 5.2",
    hint: "Most capable — hardest reasoning and long agentic work, highest cost",
  },
  {
    id: "claude-fable-5-1",
    label: "Claude Fable 5.1",
    hint: "Earlier Fable generation — hardest reasoning and long agentic work",
  },
];

/** A cheap, always-valid model id for connection tests. */
export const PING_MODEL = "claude-haiku-4-5-20251001";

export function resolveModelId(model: string, customModel: string): string {
  const custom = customModel.trim();
  if (custom.length > 0) return custom;
  const selected = model.trim();
  // Never send an empty model id (the API 400s). Fall back to a known-good default.
  return selected.length > 0 ? selected : CLAUDE_MODELS[0]!.id;
}

export function modelLabel(id: string, models: ClaudeModel[] = CLAUDE_MODELS): string {
  const known = models.find((m) => m.id === id)?.label;
  if (known) return known;
  const words = id.split(/[-_/]+/).filter(Boolean);
  if (words.length > 1 && /^\d{8}$/.test(words[words.length - 1] ?? "")) words.pop();
  return words.map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
}
