import { frontmatterBlock } from "../markdown/frontmatter";

/** Parse and edit the same excerpt and interpretation, preserving all other text. */
export function evidenceBody(body: string): { excerpt: string; interpretation?: string; start: number; end: number } {
  const lines = body.split("\n");
  const anchor = lines.findIndex(line => line.trim() === "^excerpt");
  let last = anchor;
  if (anchor < 0) {
    last = lines.findIndex(line => line.startsWith(">"));
    while (lines[last]?.startsWith(">")) last++;
  } else {
    while (last > 0 && !lines[last - 1]?.startsWith(">")) last--;
  }
  let first = last;
  while (lines[first - 1]?.startsWith(">")) first--;
  const excerpt = lines.slice(first, last).map(line => line.replace(/^> ?/, "").replace(/\r$/, "")).join("\n").trim();
  let index = anchor >= 0 ? anchor + 1 : Math.max(0, last);
  while (index < lines.length && !lines[index]?.trim()) index++;
  const start = lines.slice(0, index).join("\n").length + (index > 0 && index < lines.length ? 1 : 0);
  if (!/^Interpretation:/i.test(lines[index] ?? "")) return { excerpt, start, end: start };
  let next = index + 1;
  while (next < lines.length && !/^\s*[#>]/.test(lines[next]!)) next++;
  while (next > index + 1 && !lines[next - 1]?.trim()) next--;
  const block = lines.slice(index, next).join("\n").replace(/\r$/, "");
  return { excerpt, start, end: start + block.length, interpretation: block.slice("Interpretation:".length).trim() };
}

export function upsertInterpretation(content: string, interpretation: string): string {
  const trimmed = interpretation.trim();
  if (!trimmed) throw new Error("Interpretation must not be empty");
  const front = frontmatterBlock(content);
  const offset = front?.end ?? 0;
  const eol = front?.eol ?? (content.includes("\r\n") ? "\r\n" : "\n");
  const { excerpt, start, end } = evidenceBody(content.slice(offset));
  if (!excerpt) throw new Error("Cannot edit an interpretation without an evidence excerpt");
  const block = "Interpretation: " + trimmed.replace(/\r?\n/g, eol);
  const before = content.slice(0, offset + start);
  const after = content.slice(offset + end);
  if (start !== end) return before + block + after;
  const separator = before.endsWith(eol + eol) ? "" : before.endsWith(eol) ? eol : eol + eol;
  return before + separator + block + eol + (after ? eol + after : "");
}
