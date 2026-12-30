// Pure (Obsidian-free) per-message chat-control state and the logic that turns
// it into the model-aware request fields. Tested directly; the ChatView owns
// the UI and the provider owns the wire format.

import { clampEffort, effortWithThinkingOff, type ModelCapabilities } from "../models/catalog";

export interface ChatControls {
  /** Model id selected in the chat header (overrides settings default for the session). */
  model: string;
  /** Extended thinking requested by the user. */
  thinking: boolean;
  /** Effort level for thinking/agentic depth (only used when the model supports effort). */
  effort: string;
  /** Render the model's reasoning in a collapsible block. */
  showThinking: boolean;
  /** Sampling temperature (only used when the model accepts it). null = model default. */
  temperature: number | null;
  /** Per-message max output tokens override. null = use settings default. */
  maxTokens: number | null;
}

export function defaultChatControls(model: string): ChatControls {
  return { model, thinking: false, effort: "high", showThinking: true, temperature: null, maxTokens: null };
}

/** The request-shaping fields derived from controls + the active model's capabilities. */
export interface RequestShape {
  /** `thinking` object for the request body, or undefined when not applicable. */
  thinking?: { type: "adaptive" } | { type: "enabled"; budget_tokens: number } | { type: "disabled" } | { type: "between_tools" };
  /** `output_config` object (currently just effort), or undefined. */
  outputConfig?: { effort: string };
  /** What thinking blocks hold: summarized reasoning, nothing, or progress notes between tool calls. */
  thinkingDisplay?: "summarized" | "omitted" | "updates";
  /** Temperature to send, or undefined when the model rejects it / user left it default. */
  temperature?: number;
  /** Resolved max output tokens. */
  maxTokens: number;
}

/**
 * Turn the user's controls into concrete request fields for the active model,
 * dropping anything that model would reject. `fallbackMaxTokens` is the settings
 * default used when the per-message override is null. `budgetFraction` decides
 * how much of max_tokens to give a budget-style thinking model. `progressNotes`
 * asks for notes between tool calls; reasoning the user chose to see comes first.
 */
export function shapeRequest(
  controls: ChatControls,
  fallbackMaxTokens: number,
  caps: ModelCapabilities,
  options: { progressNotes?: boolean } = {},
): RequestShape {
  const maxTokens = controls.maxTokens && controls.maxTokens > 0 ? controls.maxTokens : fallbackMaxTokens;
  const shape: RequestShape = { maxTokens };

  // ---- thinking ----
  if (controls.thinking) {
    if (caps.thinking === "adaptive" || caps.thinking === "always") {
      shape.thinking = { type: "adaptive" };
      shape.thinkingDisplay = controls.showThinking ? "summarized" : options.progressNotes ? "updates" : "omitted";
    } else if (caps.thinking === "budget") {
      // Older models: a fixed budget that must satisfy 1024 ≤ budget < max_tokens.
      // When max_tokens leaves no room for a valid budget, omit thinking entirely
      // rather than send a request the API rejects with HTTP 400.
      if (maxTokens > 1024) {
        const budget = Math.min(Math.max(1024, Math.floor(maxTokens * 0.5)), maxTokens - 1);
        shape.thinking = { type: "enabled", budget_tokens: budget };
      }
    }
    // caps.thinking === "none": thinking unsupported — emit nothing.
    // caps.thinking === "always" with the toggle off: omit; `disabled` would 400.
  } else if (caps.thinking === "adaptive" && caps.thinkingOff) {
    // Explicitly turn thinking off so adaptive models don't silently think.
    shape.thinking = { type: caps.thinkingOff };
    // With thinking off this way the notes come without a display value; the mark tells the provider to read them.
    if (options.progressNotes && caps.thinkingOff === "between_tools") shape.thinkingDisplay = "updates";
  } else if (caps.thinking === "always" && options.progressNotes) {
    shape.thinking = { type: "adaptive" };
    shape.thinkingDisplay = "updates";
  }

  // ---- effort ----
  const eff = clampEffort(caps, controls.effort);
  if (eff) {
    const off = shape.thinking?.type === "disabled" || shape.thinking?.type === "between_tools";
    shape.outputConfig = { effort: off ? effortWithThinkingOff(caps, eff) : eff };
  }

  // ---- temperature ----
  // Only send when the model accepts it, the user set one, AND thinking is off
  // (thinking models ignore/!allow sampling params).
  if (caps.temperature && controls.temperature !== null && !controls.thinking) {
    shape.temperature = controls.temperature;
  }

  return shape;
}

/** Which chat knobs the active model gets; always-thinking models keep effort with Think off. */
export function knobVisibility(caps: ModelCapabilities, controls: ChatControls): { think: boolean; effort: boolean; showReasoning: boolean } {
  const think = caps.thinking !== "none";
  const reasoning = caps.thinking === "adaptive" || caps.thinking === "always";
  return {
    think,
    effort: think && caps.effortLevels.length > 0 && (controls.thinking || caps.thinking === "always"),
    showReasoning: reasoning && controls.thinking,
  };
}
