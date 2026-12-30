import { describe, it, expect } from "vitest";
import { parseModelList } from "../src/claude/modelList";
import { clampEffort, effortWithThinkingOff, UNREPORTED } from "../src/models/catalog";
import { apiModel, capsOf, catalogOver, MODELS_API_RESPONSE } from "./fakes/modelsApi";

const ALL = ["low", "medium", "high", "xhigh", "max"];

describe("request fields from the Models API", () => {
  it("Haiku 5.5 — adaptive thinking that can be disabled, every effort level, no sampling, 1M window", () => {
    const haiku = parseModelList(MODELS_API_RESPONSE).find((model) => model.id === "claude-haiku-5-5")!;
    expect(haiku.capabilities).toEqual({ temperature: false, thinking: "adaptive", effortLevels: ALL, thinkingOff: "disabled" });
    expect(haiku).toMatchObject({ label: "Claude Haiku 5.5", contextWindow: 1_000_000, maxOutput: 128_000 });
  });
  it("Haiku 4.5 — budget thinking, no effort, sampling accepted, under its dated and undated id", () => {
    for (const id of ["claude-haiku-4-5", "claude-haiku-4-5-20251001"]) {
      expect(capsOf(id)).toEqual({ temperature: true, thinking: "budget", effortLevels: [] });
    }
  });
  it("a provider that lists the undated id answers for the dated one", async () => {
    const catalog = catalogOver(() => "credential", async () => ({ data: [apiModel("claude-haiku-4-5", "Claude Haiku 4.5", ["enabled", "disabled"], [], 200_000, 64_000)] }));
    await catalog.refresh();
    expect(catalog.capabilities("claude-haiku-4-5-20251001").thinking).toBe("budget");
    expect(catalog.contextWindow("claude-haiku-4-5-20251001")).toBe(200_000);
    expect(catalog.capabilities("claude-haiku-4").thinking).toBe("none");
  });
  it("a model whose only thinking type is adaptive always thinks", () => {
    for (const id of ["claude-opus-5-6", "claude-sonnet-5-6", "claude-fable-5-2", "claude-opus-5-5", "claude-fable-5-1", "claude-fable-5"]) {
      expect(capsOf(id)).toEqual({ temperature: false, thinking: "always", effortLevels: ALL });
    }
  });
  it("Sonnet 5.5 turns thinking off with between_tools", () => {
    expect(capsOf("claude-sonnet-5-5")).toEqual({ temperature: false, thinking: "adaptive", effortLevels: ALL, thinkingOff: "between_tools" });
  });
  it("Opus 5 / 4.8 / 4.7 and Sonnet 5 — adaptive thinking, disabled accepted, no sampling", () => {
    for (const id of ["claude-opus-5", "claude-opus-4-8", "claude-opus-4-7", "claude-sonnet-5"]) {
      expect(capsOf(id)).toEqual({ temperature: false, thinking: "adaptive", effortLevels: ALL, thinkingOff: "disabled" });
    }
  });
  it("Opus 4.6 / Sonnet 4.6 — adaptive thinking, sampling accepted, max effort without xhigh", () => {
    for (const id of ["claude-opus-4-6", "claude-sonnet-4-6"]) {
      expect(capsOf(id)).toEqual({ temperature: true, thinking: "adaptive", alsoSupportsThinkingBudget: true, effortLevels: ["low", "medium", "high", "max"], thinkingOff: "disabled" });
    }
  });
  it("a model that does not think takes sampling parameters and no thinking field", () => {
    expect(parseModelList({ data: [apiModel("vendor-small-1", "Small", [], [])] })[0]!.capabilities).toEqual({ temperature: true, thinking: "none", effortLevels: [] });
  });
  it("an entry with no capabilities object reports none", () => {
    expect(parseModelList({ data: [{ type: "model", id: "claude-brand-new-7" }] })).toEqual([{ id: "claude-brand-new-7", label: "claude-brand-new-7" }]);
  });
  it("leaves out retired models", () => {
    expect(parseModelList({ data: [{ ...apiModel("claude-old-1", "Old", [], []), lifecycle: "retired" }] })).toEqual([]);
  });
  it("a model the provider did not report gets required fields only", () => {
    expect(capsOf("my-local-llama")).toBe(UNREPORTED);
    expect(UNREPORTED).toEqual({ temperature: false, thinking: "none", effortLevels: [] });
  });
});

describe("clampEffort / effortWithThinkingOff", () => {
  it("returns null when the model takes no effort", () => {
    expect(clampEffort(capsOf("claude-haiku-4-5"), "high")).toBeNull();
  });
  it("keeps a level the model accepts and replaces any other with high", () => {
    expect(clampEffort(capsOf("claude-opus-4-8"), "xhigh")).toBe("xhigh");
    expect(clampEffort(capsOf("claude-sonnet-4-6"), "max")).toBe("max");
    expect(clampEffort(capsOf("claude-sonnet-4-6"), "xhigh")).toBe("high");
  });
  it("uses the top level when the model has no high", () => {
    expect(clampEffort({ ...UNREPORTED, effortLevels: ["low", "medium"] }, "max")).toBe("medium");
  });
  it("sends levels above high as high once thinking is off", () => {
    expect(effortWithThinkingOff(capsOf("claude-haiku-5-5"), "max")).toBe("high");
    expect(effortWithThinkingOff(capsOf("claude-opus-5"), "xhigh")).toBe("high");
    expect(effortWithThinkingOff(capsOf("claude-opus-5"), "medium")).toBe("medium");
  });
});
