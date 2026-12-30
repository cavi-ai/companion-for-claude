import type { ListedModel } from "../models/catalog";
import type { PluginSettings } from "../types";

/** The chosen model id, a custom id first; empty until the user has chosen one. */
export function resolveModelId(model: string, customModel: string): string {
  return customModel.trim() || model.trim();
}

/** The settings that select a model: a reported id goes in the model field, any other in the custom id field. */
export function modelSelection(id: string, reported: boolean): Pick<PluginSettings, "model" | "customModel"> {
  return reported ? { model: id, customModel: "" } : { model: "", customModel: id };
}

const CHOSEN_MODEL_PROVIDERS = ["anthropic", "claude-cli", "ollama", "openai-compat"];

/** Chat on these providers waits until a model is chosen; the others have a CLI default or are set up with a model. */
export function modelMissing(providerId: string, model: string): boolean {
  return CHOSEN_MODEL_PROVIDERS.includes(providerId) && model.trim() === "";
}

/** The reported label, else a readable form of the id. */
export function modelLabel(id: string, models: readonly ListedModel[] = []): string {
  const known = models.find((m) => m.id === id)?.label;
  if (known) return known;
  const words = id.split(/[-_/]+/).filter(Boolean);
  if (words.length > 1 && /^\d{8}$/.test(words[words.length - 1] ?? "")) words.pop();
  return words.map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
}
