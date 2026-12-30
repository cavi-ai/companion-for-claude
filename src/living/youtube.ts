// Fetch a YouTube video's caption track for source enrichment and living views.

import Defuddle from "defuddle";
import { safePublicWebUrl } from "../discovery/safeUrl";
import type { WebCaptureIo } from "../research/webCapture";
import { parseTranscript, youtubeId, type Transcript } from "./transcript";

export interface VideoTranscriptIo extends Pick<WebCaptureIo, "fetchHtml" | "parseHtml"> {
  /** Fetch for the extractor's own requests (e.g. Obsidian's requestUrl behind the fetch API). */
  fetch: typeof fetch;
}

/** The video's transcript, or null when the URL is not a YouTube video or it has no captions. */
export async function fetchVideoTranscript(url: string, io: VideoTranscriptIo): Promise<Transcript | null> {
  const safe = safePublicWebUrl(url);
  const id = safe && youtubeId(safe);
  if (!id) return null;
  const watchUrl = `https://www.youtube.com/watch?v=${id}`;
  const html = await io.fetchHtml(watchUrl);
  if (!html.trim()) return null;
  const result = await new Defuddle(io.parseHtml(html), { url: watchUrl, markdown: true, useAsync: true, fetch: io.fetch }).parseAsync();
  const text = result.variables?.transcript;
  return typeof text === "string" ? parseTranscript(text) : null;
}
