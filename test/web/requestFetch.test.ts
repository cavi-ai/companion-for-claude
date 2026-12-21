import { describe, expect, it, vi } from "vitest";
import { requestUrlCaptureIo, requestUrlFetch } from "../../src/web/requestFetch";
import { fetchVideoTranscript } from "../../src/living/youtube";

const reply = (status: number, text: string) => ({ status, text, headers: { "content-type": "application/json" }, arrayBuffer: new TextEncoder().encode(text).buffer, json: null });

describe("requestUrlFetch", () => {
  it("sends the method, headers and body through requestUrl and returns its reply as a Response", async () => {
    const request = vi.fn(async () => reply(200, '{"ok":true}'));
    const response = await requestUrlFetch(request as never)(new URL("https://www.youtube.com/youtubei/v1/player"), {
      method: "POST",
      headers: { "Content-Type": "application/json", "User-Agent": "test" },
      body: "{}",
    });
    expect(request).toHaveBeenCalledWith({
      url: "https://www.youtube.com/youtubei/v1/player",
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": "test" },
      body: "{}",
      throw: false,
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(await response.json()).toEqual({ ok: true });
  });

  it("keeps error statuses, empties a 204, and rejects when the signal aborts", async () => {
    expect((await requestUrlFetch(async () => reply(404, "missing") as never)("https://x.test")).status).toBe(404);
    expect(await (await requestUrlFetch(async () => reply(204, "") as never)("https://x.test")).text()).toBe("");
    const controller = new AbortController();
    const pending = requestUrlFetch(() => new Promise(() => undefined))("https://x.test", { signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toThrow("aborted");
  });

  it("removes the abort listener after both normal resolution and rejection", async () => {
    const ac1 = new AbortController();
    const add1 = vi.spyOn(ac1.signal, "addEventListener");
    const rem1 = vi.spyOn(ac1.signal, "removeEventListener");
    await requestUrlFetch(async () => reply(200, "ok") as never)("https://x.test", { signal: ac1.signal });
    expect(add1).toHaveBeenCalledTimes(1);
    expect(rem1).toHaveBeenCalledWith("abort", add1.mock.calls[0]![1]);

    const ac2 = new AbortController();
    const add2 = vi.spyOn(ac2.signal, "addEventListener");
    const rem2 = vi.spyOn(ac2.signal, "removeEventListener");
    await expect(
      requestUrlFetch(async () => { throw new Error("network down"); })("https://x.test", { signal: ac2.signal }),
    ).rejects.toThrow("network down");
    expect(add2).toHaveBeenCalledTimes(1);
    expect(rem2).toHaveBeenCalledWith("abort", add2.mock.calls[0]![1]);
  });
});

describe("requestUrlCaptureIo", () => {
  it("reads a page with GET, refuses error statuses, and passes markdown conversion through", async () => {
    const request = vi.fn(async ({ url }: { url: string }) => reply(url.endsWith("/gone") ? 410 : 200, "<p>page</p>"));
    const toMarkdown = (html: string) => `md:${html}`;
    const io = requestUrlCaptureIo(request as never, toMarkdown);
    expect(await io.fetchHtml("https://x.test/page")).toBe("<p>page</p>");
    expect(request).toHaveBeenCalledWith({ url: "https://x.test/page", method: "GET", throw: false });
    await expect(io.fetchHtml("https://x.test/gone")).rejects.toThrow("Fetch failed with status 410");
    expect(io.toMarkdown).toBe(toMarkdown);
    expect((await io.fetch("https://x.test/feed")).status).toBe(200);
  });
});

describe("fetchVideoTranscript", () => {
  it("fetches nothing for a URL that is not a YouTube video", async () => {
    const fetchHtml = vi.fn(async () => "<html></html>");
    expect(await fetchVideoTranscript("https://vimeo.com/12345", { fetchHtml, parseHtml: vi.fn(), fetch: vi.fn() })).toBeNull();
    expect(await fetchVideoTranscript("javascript:alert(1)", { fetchHtml, parseHtml: vi.fn(), fetch: vi.fn() })).toBeNull();
    expect(fetchHtml).not.toHaveBeenCalled();
  });
});
