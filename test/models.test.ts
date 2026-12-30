import { describe, it, expect } from "vitest";
import { modelLabel, modelMissing, modelSelection, resolveModelId } from "../src/claude/models";

describe("resolveModelId", () => {
  it("prefers a non-empty custom id over the dropdown", () => {
    expect(resolveModelId("claude-sonnet-4-6", "my-snapshot-id")).toBe("my-snapshot-id");
  });
  it("uses the dropdown when custom is blank/whitespace", () => {
    expect(resolveModelId("claude-sonnet-4-6", "   ")).toBe("claude-sonnet-4-6");
    expect(resolveModelId("claude-opus-4-8", "")).toBe("claude-opus-4-8");
  });
  it("names no model until one is chosen", () => {
    expect(resolveModelId("  ", "  ")).toBe("");
  });
});

describe("modelSelection", () => {
  it("round-trips a reported id and a typed id through resolveModelId", () => {
    for (const reported of [true, false]) {
      const { model, customModel } = modelSelection("gateway/model", reported);
      expect(resolveModelId(model, customModel)).toBe("gateway/model");
      expect(customModel === "").toBe(reported);
    }
  });
});

describe("modelMissing", () => {
  it("asks for a model only on the providers that need a chosen one", () => {
    expect(modelMissing("anthropic", " ")).toBe(true);
    expect(modelMissing("claude-cli", "")).toBe(true);
    expect(modelMissing("ollama", "")).toBe(true);
    expect(modelMissing("openai-compat", "")).toBe(true);
    expect(modelMissing("codex-cli", "")).toBe(false);
    expect(modelMissing("anthropic", "m")).toBe(false);
  });
});

describe("modelLabel", () => {
  it("prefers the reported label", () => {
    expect(modelLabel("claude-sonnet-5-5", [{ id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" }])).toBe("Claude Sonnet 5.5");
  });
  it("formats unknown ids instead of leaking the slug", () => {
    expect(modelLabel("e2e-model")).toBe("E2e Model");
    expect(modelLabel("claude-sonnet-5")).toBe("Claude Sonnet 5");
    expect(modelLabel("claude-opus-4-1-20250805")).toBe("Claude Opus 4 1");
    expect(modelLabel("qwen2.5-coder:7b")).toBe("Qwen2.5 Coder:7b");
    expect(modelLabel("meta/llama-3.1-8b")).toBe("Meta Llama 3.1 8b");
  });
  it("returns an empty id unchanged", () => {
    expect(modelLabel("")).toBe("");
  });
});
