// Compact system-prompt digest of the resolved ontology so the model emits
// conforming frontmatter on notes it creates (spec 2026-07-08 §3.1). Pure.

import type { ResolvedType } from "./types";
import { requiredLink, singleLink } from "./relations";

export function ontologyDigest(types: ResolvedType[]): string {
  if (types.length === 0) return "";
  const lines = types.map((t) => {
    const props = t.properties.map((p) => `${p.key}${p.required ? "" : "?"} (${p.type})`).join(", ");
    const rels = t.relations.map((r) => {
      const suffix = requiredLink(t.name, r.key) ? " (one)" : singleLink(t.name, r.key) ? "? (one)" : "";
      return `${r.key}${suffix} → ${r.targets.join("|")}`;
    }).join(", ");
    let line = `- ${t.name}`;
    if (props) line += `: ${props}`;
    if (rels) line += `${props ? ";" : ":"} relations: ${rels}`;
    return line;
  });
  return [
    'Use the declared type and properties. Relations marked (one) take a single quoted wikilink string, e.g. "[[Research/Study/Project.md]]". Other relations take lists of wikilinks. Link only known notes.',
    ...lines,
  ].join("\n");
}
