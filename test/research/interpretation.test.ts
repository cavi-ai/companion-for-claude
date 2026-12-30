import { describe, it, expect } from "vitest";
import { evidenceBody, upsertInterpretation } from "../../src/research/interpretation";

const evidenceNote = [
  "---",
  "type: evidence",
  "---",
  "",
  "# Evidence",
  "",
  "> Participants took 23 minutes to refocus.",
  "",
  "^excerpt",
  "",
].join("\n");

describe("upsertInterpretation", () => {
  it("edits only the reading after the anchor and keeps quoted text and YAML intact", () => {
    const header = '---\r\ntitle: "Interpretation: results"\r\ntype: evidence\r\n---\r\n';
    const body = "# Evidence\r\n\r\n> Interpretation: original\r\n> second line\r\n\r\n^excerpt\r\n\r\nInterpretation: Old\r\n\r\n> [!note] Personal\r\n";
    const saved = upsertInterpretation(header + body, "New");
    expect(saved).toBe(header + body.replace("Old", "New"));
    expect(evidenceBody(saved.slice(header.length))).toMatchObject({ excerpt: "Interpretation: original\nsecond line", interpretation: "New" });
  });

  it("inserts before personal annotations and excludes unrelated quotes on both sides", () => {
    const original = "> Preface\n\n> First\n> Second\n\n^excerpt\n\n> [!note] Personal\n";
    const updated = upsertInterpretation(original, "Result");
    expect(updated).toBe(original.replace("> [!note]", "Interpretation: Result\n\n> [!note]"));
    expect(evidenceBody(updated).excerpt).toBe("First\nSecond");
  });

  it("appends an Interpretation block after the excerpt anchor", () => {
    const out = upsertInterpretation(evidenceNote, "Refocus is costly after interruption.");
    expect(out).toContain("^excerpt\n\nInterpretation: Refocus is costly after interruption.\n");
    expect(out).toContain("> Participants took 23 minutes to refocus.");
  });

  it("replaces an existing Interpretation block without touching the rest", () => {
    const withInterp = `${evidenceNote}\nInterpretation: Old reading.\n`;
    const out = upsertInterpretation(withInterp, "New reading.");
    expect(out).toContain("Interpretation: New reading.");
    expect(out).not.toContain("Old reading.");
    expect(out.match(/Interpretation:/g)).toHaveLength(1);
  });

  it("replaces a multi-line Interpretation block up to the next heading", () => {
    const withInterp = `${evidenceNote}\nInterpretation: Line one\nline two\n\n## Notes\nkeep me\n`;
    const out = upsertInterpretation(withInterp, "Condensed.");
    expect(out).toContain("Interpretation: Condensed.");
    expect(out).toContain("## Notes\nkeep me");
    expect(out).not.toContain("line two");
  });

  it.each(["\n", "\r\n"])("reopens and replaces every interpretation paragraph with %j line endings", (eol) => {
    const body = ["> Excerpt", "", "^excerpt", "", "> [!note] Personal", ""].join(eol);
    const interpretation = "First paragraph\n\nSecond paragraph";
    const saved = upsertInterpretation(body, interpretation);
    expect(evidenceBody(saved).interpretation?.replace(/\r\n/g, "\n")).toBe(interpretation);
    expect(upsertInterpretation(saved, "Updated")).toBe(body.replace("> [!note]", `Interpretation: Updated${eol}${eol}> [!note]`));
  });

  it("writes dollar sequences literally when replacing", () => {
    const out = upsertInterpretation(`${evidenceNote}\nInterpretation: Old reading.\n`, "Costs $$5 and $& more.");
    expect(out).toContain("Interpretation: Costs $$5 and $& more.");
    expect(out).not.toContain("Old reading.");
  });

  it("trims and rejects empty interpretations", () => {
    expect(() => upsertInterpretation(evidenceNote, "   ")).toThrow(/must not be empty/);
  });
});
