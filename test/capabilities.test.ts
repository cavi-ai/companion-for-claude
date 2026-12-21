import { describe, it, expect } from "vitest";
import { capabilitiesFor, effortLevels, clampEffort } from "../src/claude/capabilities";

describe("capabilitiesFor", () => {
  it("Opus 4.8 / 4.7 — no temperature, adaptive thinking, effort incl. max", () => {
    for (const id of ["claude-opus-4-8", "claude-opus-4-7"]) {
      const c = capabilitiesFor(id);
      expect(c.temperature).toBe(false);
      expect(c.thinking).toBe("adaptive");
      expect(c.effort).toBe(true);
      expect(c.effortMax).toBe(true);
    }
  });
  it("Opus 5 — no temperature, adaptive thinking, effort incl. max", () => {
    const c = capabilitiesFor("claude-opus-5");
    expect(c.temperature).toBe(false);
    expect(c.thinking).toBe("adaptive");
    expect(c.effort).toBe(true);
    expect(c.effortMax).toBe(true);
  });
  it("Opus 4.6 / 4.5 — temperature ok, adaptive thinking, effort incl. max", () => {
    for (const id of ["claude-opus-4-6", "claude-opus-4-5"]) {
      const c = capabilitiesFor(id);
      expect(c.temperature).toBe(true);
      expect(c.thinking).toBe("adaptive");
      expect(c.effortMax).toBe(true);
    }
  });
  it("Sonnet 5 drops temperature while Sonnet 4.6 still accepts it", () => {
    expect(capabilitiesFor("claude-sonnet-5")).toMatchObject({
      temperature: false,
      thinking: "adaptive",
      effort: true,
      effortMax: false,
    });
    expect(capabilitiesFor("claude-sonnet-4-6").temperature).toBe(true);
  });
  it("Sonnet 5.5 — adaptive thinking, turned off via between_tools at high effort or below", () => {
    expect(capabilitiesFor("claude-sonnet-5-5")).toEqual({
      temperature: false, thinking: "adaptive", effort: true, effortMax: true,
      maxEffortWithoutThinking: "high", thinkingOff: "between_tools",
    });
  });
  it("Opus 5.6/5.5, Sonnet 5.6, Fable 5/5.1/5.2, Mythos 5/5.1/5.2 — thinking always on, full effort, no temperature", () => {
    for (const id of ["claude-opus-5-6", "claude-sonnet-5-6", "claude-fable-5-2", "claude-mythos-5-2", "claude-opus-5-5", "claude-fable-5-1", "claude-fable-5", "claude-mythos-5-1", "claude-mythos-5"]) {
      expect(capabilitiesFor(id)).toMatchObject({ temperature: false, thinking: "always", effort: true, effortMax: true });
    }
  });
  it("Fable and Mythos reject temperature", () => {
    for (const id of ["claude-fable-5", "claude-mythos-5", "claude-mythos-preview"]) {
      expect(capabilitiesFor(id).temperature).toBe(false);
    }
  });
  it("Haiku 4.5 — adaptive thinking, no effort (incl. dated snapshot)", () => {
    for (const id of ["claude-haiku-4-5", "claude-haiku-4-5-20251001"]) {
      const c = capabilitiesFor(id);
      expect(c.thinking).toBe("adaptive");
      expect(c.effort).toBe(false);
    }
  });
  it("Sonnet 4.5 / older — budget thinking, no effort, temperature ok", () => {
    const c = capabilitiesFor("claude-sonnet-4-5");
    expect(c.thinking).toBe("budget");
    expect(c.effort).toBe(false);
    expect(c.temperature).toBe(true);
  });
  it("unknown / custom id — conservative: temperature on, no thinking/effort", () => {
    const c = capabilitiesFor("my-local-llama");
    expect(c).toEqual({ temperature: true, thinking: "none", effort: false, effortMax: false });
  });
});

describe("effortLevels / clampEffort", () => {
  it("returns no levels when effort is unsupported", () => {
    expect(effortLevels(capabilitiesFor("claude-haiku-4-5"))).toEqual([]);
    expect(clampEffort(capabilitiesFor("claude-haiku-4-5"), "high")).toBeNull();
  });
  it("includes max only for Opus tier", () => {
    expect(effortLevels(capabilitiesFor("claude-opus-4-8"))).toContain("max");
    expect(effortLevels(capabilitiesFor("claude-sonnet-4-6"))).not.toContain("max");
  });
  it("clamps an out-of-range effort to high", () => {
    expect(clampEffort(capabilitiesFor("claude-sonnet-4-6"), "max")).toBe("high");
    expect(clampEffort(capabilitiesFor("claude-opus-4-8"), "xhigh")).toBe("xhigh");
  });
});
