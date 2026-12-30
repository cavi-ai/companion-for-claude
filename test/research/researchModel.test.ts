import { describe, expect, it } from "vitest";
import {
  researchCoordinatorMode, researchModelChip, researchModelOptions, RESEARCH_MODELS,
} from "../../src/research/researchModel";

describe("researchCoordinatorMode", () => {
  it.each([["chat", "current"], ["claude", "claude"], ["local", "local"], ["off", "disabled"]] as const)("%s -> %s", (m, mode) => {
    expect(researchCoordinatorMode(m)).toBe(mode);
  });
  it("covers every model", () => expect(RESEARCH_MODELS).toHaveLength(4));
});

describe("researchModelChip", () => {
  const base = { providerLabel: "Claude Code", modelId: "sonnet", available: true };
  it("names provider and model", () => {
    expect(researchModelChip({ ...base, model: "chat" })).toEqual({ text: "AI · Claude Code · sonnet", available: true });
    expect(researchModelChip({ providerLabel: "Claude API", modelId: "m1", available: true, model: "claude" }).text).toBe("AI · Claude API · m1");
    expect(researchModelChip({ providerLabel: "Ollama", modelId: "llama", available: true, model: "local" }).text).toBe("AI · Ollama · llama");
  });
  it("off", () => expect(researchModelChip({ ...base, model: "off" })).toEqual({ text: "AI off", available: true }));
  it("unavailable", () => {
    expect(researchModelChip({ ...base, model: "chat", available: false })).toEqual({ text: "AI · set up Claude Code", available: false });
  });
});

describe("researchModelOptions", () => {
  it("labels", () => {
    expect(researchModelOptions({ providerLabel: "Codex", modelId: "gpt" }, { modelId: "qwen" })).toEqual({
      chat: "Same as chat — Codex · gpt", claude: "Claude API", local: "Local — qwen", off: "Off",
    });
  });
});
