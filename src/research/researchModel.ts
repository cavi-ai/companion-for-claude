export type ResearchModel = "chat" | "claude" | "local" | "off";
export const RESEARCH_MODELS: readonly ResearchModel[] = ["chat", "claude", "local", "off"];

export function researchCoordinatorMode(model: ResearchModel): "current" | "claude" | "local" | "disabled" {
  if (model === "chat") return "current";
  if (model === "off") return "disabled";
  return model;
}

export interface ResearchModelStatus { model: ResearchModel; providerLabel: string; modelId: string; available: boolean; needsModel?: boolean }

export function researchModelChip(status: ResearchModelStatus): { text: string; available: boolean } {
  if (status.model === "off") return { text: "AI off", available: true };
  if (!status.available) return { text: `AI · set up ${status.providerLabel}`, available: false };
  if (status.needsModel) return { text: `AI · ${status.providerLabel} · choose a model`, available: false };
  return { text: `AI · ${status.providerLabel} · ${status.modelId}`, available: true };
}

export function researchModelOptions(
  chat: { providerLabel: string; modelId: string },
  local: { modelId: string },
): Record<ResearchModel, string> {
  return {
    chat: `Same as chat — ${[chat.providerLabel, chat.modelId].filter(Boolean).join(" · ")}`,
    claude: "Claude API",
    local: ["Local", local.modelId].filter(Boolean).join(" — "),
    off: "Off",
  };
}
