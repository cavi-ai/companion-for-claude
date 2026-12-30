// Turns the citations of a reply into Markdown links to their sources. Pure.

/** A document a citation can point at by its position in the conversation; one the user attached has no address. */
export interface CitedDocument {
  url?: string;
  title?: string;
}

type Fields = Record<string, unknown>;

const PASSAGE_MAX = 150;

const fields = (value: unknown): Fields => (typeof value === "object" && value !== null ? (value as Fields) : {});
const text = (value: unknown): string | undefined => (typeof value === "string" && value.trim() ? value.trim() : undefined);

/** The document a content block adds to the conversation, if it is one. */
export function citedDocument(block: object): CitedDocument | undefined {
  const { type, content } = block as Fields;
  if (type === "document") return {};
  if (type !== "web_fetch_tool_result") return undefined;
  const page = fields(content);
  if (page.type !== "web_fetch_result") return undefined;
  const url = text(page.url);
  const title = text(fields(page.content).title);
  return { ...(url ? { url } : {}), ...(title ? { title } : {}) };
}

/** The links that follow a cited text: one per source, with the cited passage as the link title. Empty without citations. */
export function citationLinks(citations: unknown, documents: readonly CitedDocument[]): string {
  if (!Array.isArray(citations)) return "";
  const links = new Map<string, string>();
  for (const citation of citations.map(fields)) {
    const title = text(citation.title) ?? text(citation.document_title);
    const url = text(citation.url) ?? (typeof citation.document_index === "number" ? documentAt(documents, citation.document_index, title)?.url : undefined);
    const key = url ?? title;
    if (key === undefined || links.has(key)) continue;
    const label = (title ?? key).replace(/\s+/g, " ").replace(/[\\[\]`*_<]/g, "\\$&");
    if (!url || !/^https?:\/\//i.test(url)) {
      links.set(key, label);
      continue;
    }
    const passage = text(citation.cited_text)?.replace(/\s+/g, " ").slice(0, PASSAGE_MAX).replace(/[\\"]/g, "\\$&");
    links.set(key, `[${label}](<${url.replace(/[<>\s]/g, encodeURIComponent)}>${passage ? ` "${passage}"` : ""})`);
  }
  return links.size > 0 ? ` (${[...links.values()].join(", ")})` : "";
}

/** The numbered document, unless its title says it is another one. */
function documentAt(documents: readonly CitedDocument[], index: number, title: string | undefined): CitedDocument | undefined {
  const numbered = documents[index];
  if (numbered && (!title || numbered.title === title)) return numbered;
  return documents.find((doc) => doc.title !== undefined && doc.title === title);
}
