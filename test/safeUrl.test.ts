import { parseHTML } from "linkedom";
import { describe, expect, it, vi } from "vitest";
import { safePublicWebUrl, safeWebUrl } from "../src/discovery/safeUrl";
import { captureWebSource, type WebCaptureIo } from "../src/research/webCapture";
import { requestUrlCaptureIo } from "../src/web/requestFetch";

const ARTICLE_HTML = `<!DOCTYPE html>
<html>
<head><title>Public Article</title></head>
<body>
  <article>
    <h1>Public Article</h1>
    <p>This paragraph holds enough real body text for Defuddle extraction to succeed
    on a legitimate public article URL with query parameters or a fragment.</p>
    <p>A second paragraph provides additional context so content scoring consistently
    retains the main article section across test runs.</p>
  </article>
</body>
</html>`;

const BLOCKED_URLS = [
  "http://127.0.0.1:8080/",
  "http://localhost/",
  "http://169.254.169.254/latest/meta-data/",
  "http://[::1]/",
  "http://[::ffff:127.0.0.1]/",
  "http://10.0.0.1/",
  "http://192.168.1.1/",
  "http://172.16.0.1/",
  "http://0.0.0.0/",
  "http://[fd00::1]/",
  "http://[fc00::1]/",
  "http://[fe80::1]/",
  "http://printer.local/",
  "http://foo.internal/",
  "http://user:pass@example.com/",
  "http://@example.com/",
  "file:///etc/passwd",
  "javascript:alert(1)",
  "not a url",
];

function makeIo(html: string): WebCaptureIo & { fetchHtml: ReturnType<typeof vi.fn> } {
  return {
    fetchHtml: vi.fn(async () => html),
    parseHtml: (value: string) => parseHTML(value).document as unknown as Document,
    toMarkdown: (value: string) => value,
  };
}

describe("safePublicWebUrl", () => {
  it.each(BLOCKED_URLS)("rejects non-public or unsafe URL: %s", (url) => {
    expect(safePublicWebUrl(url)).toBeUndefined();
  });

  it.each(["192.168.1.1", "169.254.1.1"])("rejects mapped non-public IPv4 address %s", (address) => {
    expect(safePublicWebUrl(`http://[::ffff:${address}]/`)).toBeUndefined();
  });

  it("allows public http(s) URLs including query strings and fragments", () => {
    expect(safePublicWebUrl("https://example.com/article")).toBe("https://example.com/article");
    expect(safePublicWebUrl("https://example.com/article?page=2#top")).toBe("https://example.com/article?page=2#top");
    expect(safePublicWebUrl("http://example.com/article")).toBe("http://example.com/article");
  });

  it("keeps safeWebUrl permissive for non-fetch anchor checks", () => {
    expect(safeWebUrl("http://127.0.0.1:8080/")).toBe("http://127.0.0.1:8080/");
    expect(safeWebUrl("javascript:alert(1)")).toBeUndefined();
  });
});

describe("SSRF guard in captureWebSource", () => {
  it.each(BLOCKED_URLS)("refuses %s without invoking io.fetchHtml", async (url) => {
    const io = makeIo(ARTICLE_HTML);
    expect(await captureWebSource(url, io)).toBeUndefined();
    expect(io.fetchHtml).not.toHaveBeenCalled();
  });

  it("captures a valid public URL", async () => {
    const io = makeIo(ARTICLE_HTML);
    const result = await captureWebSource("https://example.com/article", io);
    expect(result?.title).toBe("Public Article");
    expect(io.fetchHtml).toHaveBeenCalledWith("https://example.com/article");
  });

  it("refuses non-public Reddit feed redirects inside redditOnlyFetch", async () => {
    const html = `<!DOCTYPE html>
<html><head>
  <title>Post : r/test</title>
  <link rel="canonical" href="https://www.reddit.com/r/test/comments/1abc23/post/">
</head><body>
  <shreddit-post permalink="/r/test/comments/1abc23/post/" author="poster"></shreddit-post>
</body></html>`;
    const send = vi.fn(async () => new Response(""));
    const io: WebCaptureIo = {
      fetchHtml: vi.fn(async () => html),
      parseHtml: (value: string) => parseHTML(value).document as unknown as Document,
      toMarkdown: (value: string) => value,
      fetch: send,
    };
    const result = await captureWebSource("http://user:pass@www.reddit.com/r/test/comments/1abc23/post/", io);
    expect(result).toBeUndefined();
    expect(io.fetchHtml).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
});

describe("SSRF guard in requestUrlCaptureIo", () => {
  it.each(BLOCKED_URLS)("throws without calling requestUrl for %s", async (url) => {
    const request = vi.fn(async () => ({ status: 200, text: "<p>ok</p>", headers: {}, arrayBuffer: new ArrayBuffer(0), json: null }));
    const io = requestUrlCaptureIo(request as never, (html) => html);
    await expect(io.fetchHtml(url)).rejects.toThrow(/Refused non-public web URL/i);
    expect(request).not.toHaveBeenCalled();
  });

  it("calls requestUrl for a valid public URL", async () => {
    const request = vi.fn(async () => ({ status: 200, text: "<p>ok</p>", headers: {}, arrayBuffer: new ArrayBuffer(0), json: null }));
    const io = requestUrlCaptureIo(request as never, (html) => html);
    expect(await io.fetchHtml("https://example.com/article")).toBe("<p>ok</p>");
    expect(request).toHaveBeenCalledWith({ url: "https://example.com/article", method: "GET", throw: false });
  });
});
