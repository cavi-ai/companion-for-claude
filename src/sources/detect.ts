import type { RawCapture, SourceType } from "./types";
import { prepareSourceMarkdown, type PreparedSourceMarkdown } from "./sourceMarkdown";

/** A source label must not mask the post URL. */
export function sourceUrlFromProperties(properties: Readonly<Record<string, unknown>>): string | undefined {
  for (const value of [properties.source, properties.url]) {
    const url = typeof value === "string" && sharedBodyUrl(value);
    if (url) return url;
  }
  return undefined;
}

/** A native share may save just a URL, without Web Clipper properties. */
function sharedBodyUrl(body: string): string | undefined {
  const value = body.trim();
  if (!/^https?:\/\/\S+$/i.test(value)) return undefined;
  try {
    const url = new URL(value);
    return url.hostname && !url.username && !url.password ? value : undefined;
  } catch { return undefined; }
}

/** Read explicit source properties, or the complete body of a URL-only share. */
export function parseClipUrl(content: string | PreparedSourceMarkdown): string | undefined {
  const prepared = typeof content === "string" ? prepareSourceMarkdown(content) : content;
  return sourceUrlFromProperties(prepared.properties) ?? sharedBodyUrl(prepared.body);
}

/** Empty, URL-only and Reddit placeholder bodies need their source page. */
export function clipNeedsPage(body: string, url: string | undefined): boolean {
  const text = body.trim();
  if (!text || (url !== undefined && sharedBodyUrl(body) === url)) return true;
  if (!url || !/^(?:#+\s*)?reddit$/i.test(text)) return false;
  try {
    return /^(?:redd\.it|(?:[\w-]+\.)*reddit\.com)$/i.test(new URL(url).hostname);
  } catch { return false; }
}

/** A `type:` stamp from a Companion-generated clipper template wins outright. */
export function parseStampedType(content: string): SourceType | undefined {
  const type = prepareSourceMarkdown(content).properties.type;
  return type === "article" || type === "video" || type === "dataset" ? type : undefined;
}

/** Classify a capture into a source type. Extension wins; then a stamped type;
 *  then URL host; default article. */
export function detectType(capture: RawCapture): SourceType {
  if (capture.kind === "datafile") return "dataset";
  const stamped = parseStampedType(capture.content);
  if (stamped) return stamped;
  // Links mentioned in the middle of an article are not its source.
  try {
    const url = new URL(capture.url ?? parseClipUrl(capture.content) ?? "");
    if (url.protocol !== "https:" && url.protocol !== "http:") return "article";
    const youtube = /(?:^|\.)youtube\.com$/.test(url.hostname)
      && (url.pathname === "/watch" || /^\/shorts\/[^/]+/.test(url.pathname));
    const short = /^(?:www\.)?youtu\.be$/.test(url.hostname) && url.pathname.length > 1;
    if (youtube || short) return "video";
  } catch { /* Missing or invalid source URL: use the article schema. */ }
  return "article";
}
