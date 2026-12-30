import { isRecord } from "../records";

export const UNKNOWN_AUTHOR = "Unknown author";

function name(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  const label = text.startsWith("[[") && text.endsWith("]]") ? text.slice(2, -2).trim() : text;
  return !label || /^(?:null|undefined|unknown(?: author)?|n\/a|none|[-~])$/i.test(label) ? undefined : text;
}

/** Unquoted wikilinks in a YAML list can parse as three levels of arrays. */
export function authorNames(value: unknown): string[] {
  const names: string[] = [];
  for (const item of Array.isArray(value) ? value.flat(2) : [value]) {
    const text = isRecord(item)
      ? name(item.name) ?? name(item.display_name) ?? name(item.username) ?? name(item.handle)
      : name(item);
    if (text) names.push(text);
  }
  return names;
}

export function authorText(value: unknown): string | undefined {
  return authorNames(value).join(", ") || undefined;
}

/** Use the post permalink or its explicit heading, never a mention in the text. */
export function postAuthor(url: string | undefined, title: unknown, body: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const { protocol, hostname, pathname } = new URL(url);
    if (!/^https?:$/.test(protocol) || !/^(?:(?:www|mobile|m)\.)?(?:x|twitter)\.com$/i.test(hostname)) return undefined;
    // Shared links under /i/ omit the account. Only trust a labelled byline.
    if (/^\/i\/(?:web\/)?(?:status|article)\/\d+(?:\/|$)/i.test(pathname)) {
      for (const heading of [title, body]) {
        if (typeof heading !== "string") continue;
        const line = heading.trimStart().replace(/^#{1,6} +/, "");
        const handle = /^Post by (@\w{1,15})(?=[:\r\n]|$)/i.exec(line)
          ?? /^[^@\r\n]{1,80}\((@\w{1,15})\) (?:on |\/ )(?:X|Twitter)(?=[ \t]*(?:[:\r\n]|$))/i.exec(line);
        if (handle) return handle[1];
      }
      return undefined;
    }
    const account = /^\/(\w{1,15})\/status(?:es)?\/\d+(?:\/|$)/i.exec(pathname)?.[1];
    return account && !/^(?:i|intent|share|home|search)$/i.test(account) ? "@" + account : undefined;
  } catch {
    return undefined;
  }
}
