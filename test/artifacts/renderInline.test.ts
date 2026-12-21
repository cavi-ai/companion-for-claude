import { afterEach, describe, expect, it, vi } from "vitest";
import { App, FakeElement } from "obsidian";
import { ArtifactModal, openArtifactExternally, renderArtifactInline, withCsp } from "../../src/artifacts/renderInline";

/** Sandbox tokens that would each hand an artifact a capability it must not have. */
const FORBIDDEN_SANDBOX_TOKENS = [
  "allow-same-origin",
  "allow-forms",
  "allow-modals",
  "allow-popups",
  "allow-popups-to-escape-sandbox",
  "allow-downloads",
  "allow-top-navigation",
  "allow-top-navigation-by-user-activation",
  "allow-pointer-lock",
  "allow-presentation",
  "allow-storage-access-by-user-activation",
];

/** The CSP directives that keep an artifact off the network and out of the vault. */
const REQUIRED_CSP_DIRECTIVES = [
  "default-src 'none'",
  "connect-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
  "img-src data: blob:",
  "font-src data:",
  "media-src data: blob:",
];

interface RenderedFrame {
  sandbox: string | null;
  allow: string | null;
  srcdoc: string;
  src: string | null;
}

function frameOf(root: FakeElement): RenderedFrame {
  const iframe = root.querySelector("iframe");
  if (!iframe) throw new Error("no iframe was rendered");
  return {
    sandbox: iframe.getAttribute("sandbox"),
    allow: iframe.getAttribute("allow"),
    srcdoc: (iframe as unknown as { srcdoc?: string }).srcdoc ?? "",
    src: iframe.getAttribute("src"),
  };
}

function inline(html: string): RenderedFrame {
  const root = new FakeElement();
  renderArtifactInline(root as unknown as HTMLElement, html, 300, "Artifact");
  return frameOf(root);
}

function fullscreen(html: string): RenderedFrame {
  const modal = new ArtifactModal(new App() as never, html, "Artifact");
  modal.open();
  return frameOf(modal.contentEl as unknown as FakeElement);
}

const PAGE = "<html><head><title>t</title></head><body><p>hi</p></body></html>";

describe.each([
  ["inline", inline],
  ["fullscreen", fullscreen],
])("artifact sandbox (%s)", (_name, render) => {
  it("sandboxes with allow-scripts and nothing else", () => {
    expect(render(PAGE).sandbox).toBe("allow-scripts");
  });

  it.each(FORBIDDEN_SANDBOX_TOKENS)("never grants %s", (token) => {
    expect(render(PAGE).sandbox ?? "").not.toContain(token);
  });

  it("delegates clipboard-write and no other permission", () => {
    expect(render(PAGE).allow).toBe("clipboard-write");
  });

  it("carries the artifact in srcdoc so the frame never navigates", () => {
    const frame = render(PAGE);
    expect(frame.src).toBeNull();
    expect(frame.srcdoc).toContain("<p>hi</p>");
  });

  it.each(REQUIRED_CSP_DIRECTIVES)("enforces %s", (directive) => {
    expect(render(PAGE).srcdoc).toContain(directive);
  });

  it("injects the CSP as a meta http-equiv, not the unenforced iframe attribute", () => {
    expect(render(PAGE).srcdoc).toContain('<meta http-equiv="Content-Security-Policy"');
  });
});

describe("artifact CSP injection", () => {
  it("puts the policy immediately after an existing <head>", () => {
    const srcdoc = inline(PAGE).srcdoc;
    expect(srcdoc).toContain('<head><meta http-equiv="Content-Security-Policy"');
    expect(srcdoc.indexOf("Content-Security-Policy")).toBeLessThan(srcdoc.indexOf("<title>"));
  });

  it("creates a head when the artifact has <html> but no <head>", () => {
    const srcdoc = inline("<html><body><p>hi</p></body></html>").srcdoc;
    expect(srcdoc).toContain("<head><meta http-equiv=");
    expect(srcdoc.indexOf("Content-Security-Policy")).toBeLessThan(srcdoc.indexOf("<body>"));
  });

  it("prepends the policy to a bare fragment", () => {
    const srcdoc = inline("<p>hi</p>").srcdoc;
    expect(srcdoc.startsWith('<meta http-equiv="Content-Security-Policy"')).toBe(true);
  });

  it("lands ahead of any script the artifact declares", () => {
    const srcdoc = inline("<html><head><script>window.x=1</script></head><body></body></html>").srcdoc;
    expect(srcdoc.indexOf("Content-Security-Policy")).toBeLessThan(srcdoc.indexOf("<script>"));
  });

  it("still applies when the artifact ships its own permissive policy", () => {
    const hostile = "<html><head><meta http-equiv=\"Content-Security-Policy\" content=\"default-src *\"></head><body></body></html>";
    const srcdoc = inline(hostile).srcdoc;
    expect(srcdoc.indexOf("connect-src 'none'")).toBeLessThan(srcdoc.indexOf("default-src *"));
  });

  it("skips <head> inside an HTML comment and injects CSP into the real <head>", () => {
    const html = "<!-- <head> --><html><head><title>x</title></head><body></body></html>";
    const guarded = withCsp(html);
    expect(guarded).toMatch(/^<!-- <head> --><html><head><meta http-equiv="Content-Security-Policy"/);
    expect(guarded.indexOf("Content-Security-Policy")).toBeGreaterThan(guarded.indexOf("-->"));
    expect(guarded.indexOf("Content-Security-Policy")).toBeLessThan(guarded.indexOf("<title>"));
  });

  it("skips <head> inside an HTML comment when only <html> exists", () => {
    const html = "<!-- <head> --><html><body><p>hi</p></body></html>";
    const guarded = withCsp(html);
    expect(guarded).toMatch(/^<!-- <head> --><html><head><meta http-equiv="Content-Security-Policy"/);
    expect(guarded.indexOf("Content-Security-Policy")).toBeGreaterThan(guarded.indexOf("-->"));
    expect(guarded.indexOf("Content-Security-Policy")).toBeLessThan(guarded.indexOf("<body>"));
  });

  it("skips <html> inside an HTML comment and targets the real <html>", () => {
    const html = "<!-- <html> --><html><body><p>hi</p></body></html>";
    const guarded = withCsp(html);
    expect(guarded).toMatch(/^<!-- <html> --><html><head><meta http-equiv="Content-Security-Policy"/);
    expect(guarded.indexOf("Content-Security-Policy")).toBeGreaterThan(guarded.indexOf("-->"));
  });

  it("handles multiple comments, doctype, and uppercase <HEAD>/<HTML> tags", () => {
    const html = '<!DOCTYPE html><!-- <HEAD> --><!-- <html> --><HTML lang="en"><HEAD><script>x()</script></HEAD><body></body></HTML>';
    const guarded = withCsp(html);
    expect(guarded).toMatch(/^<!DOCTYPE html><!-- <HEAD> --><!-- <html> --><HTML lang="en"><HEAD><meta http-equiv="Content-Security-Policy"/);
    expect(guarded.indexOf("Content-Security-Policy")).toBeLessThan(guarded.indexOf("<script>"));
  });

  it("prepends CSP in active markup when an HTML comment is unclosed", () => {
    const html = "<!-- <head><html><body><p>hi</p>";
    const guarded = withCsp(html);
    expect(guarded.startsWith('<meta http-equiv="Content-Security-Policy"')).toBe(true);
  });

  it("handles HTML5 abrupt-closing comments and --!> comment endings", () => {
    const bangClose = withCsp("<!-- <head> --!><html><head><title>x</title></head></html>");
    expect(bangClose).toMatch(/^<!-- <head> --!><html><head><meta http-equiv="Content-Security-Policy"/);

    const abrupt = withCsp("<!--><head><title>x</title></head>");
    expect(abrupt).toMatch(/^<!--><head><meta http-equiv="Content-Security-Policy"/);
  });

  it("does not mistake <header> for <head>", () => {
    const html = "<header><h1>Title</h1></header><p>hi</p>";
    const guarded = withCsp(html);
    expect(guarded.startsWith('<meta http-equiv="Content-Security-Policy"')).toBe(true);
  });
});

describe("artifact dropdown listener cleanup", () => {
  type Listener = (ev: unknown) => void;
  let activeListeners: Listener[] = [];
  let addSpy: ReturnType<typeof vi.fn>;
  let removeSpy: ReturnType<typeof vi.fn>;

  function setupDropdown(actions: Parameters<typeof renderArtifactInline>[4] = {}) {
    vi.useFakeTimers();
    activeListeners = [];
    addSpy = vi.fn((type: string, fn: Listener) => {
      if (type === "mousedown") activeListeners.push(fn);
    });
    removeSpy = vi.fn((type: string, fn: Listener) => {
      if (type === "mousedown") {
        const idx = activeListeners.indexOf(fn);
        if (idx >= 0) activeListeners.splice(idx, 1);
      }
    });
    vi.stubGlobal("activeDocument", {
      addEventListener: addSpy,
      removeEventListener: removeSpy,
    });

    const root = new FakeElement();
    renderArtifactInline(root as unknown as HTMLElement, PAGE, 300, "Artifact", actions);
    const split = root.querySelector(".cc-artifact-open-split")! as FakeElement & { isConnected: boolean };
    split.isConnected = true;
    const caret = root.querySelector(".cc-artifact-caret")!;
    const menu = root.querySelector(".cc-artifact-menu")! as FakeElement & { hasClass: (c: string) => boolean };
    menu.hasClass = (c: string) => menu.classList.has(c);

    const clickCaret = () => caret.dispatchEvent({ type: "click", stopPropagation: () => {} });
    const dispatchOutsideMousedown = (target: unknown = new FakeElement("div")) => {
      for (const listener of [...activeListeners]) listener({ target });
    };
    return { root, split, caret, menu, clickCaret, dispatchOutsideMousedown };
  }

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("rapidly toggling the dropdown before the timer fires attaches once and leaves zero listeners on close", () => {
    const { clickCaret } = setupDropdown();
    clickCaret(); // open
    clickCaret(); // close before timer fires
    clickCaret(); // reopen before timer fires
    vi.runAllTimers();

    expect(addSpy).toHaveBeenCalledTimes(1);
    expect(activeListeners).toHaveLength(1);

    clickCaret(); // close
    expect(activeListeners).toHaveLength(0);
  });

  it("cancels the pending attach timer when closed immediately after opening", () => {
    const { clickCaret } = setupDropdown();
    clickCaret(); // open
    clickCaret(); // close before timer fires
    expect(vi.getTimerCount()).toBe(0);
    vi.runAllTimers();

    expect(addSpy).not.toHaveBeenCalled();
    expect(activeListeners).toHaveLength(0);
  });

  it("cancels the pending attach timer when a menu item is clicked before the timer fires", () => {
    const openWith = vi.fn();
    const { root, clickCaret } = setupDropdown({ openWith });
    clickCaret(); // open
    const firstItem = root.querySelector(".cc-artifact-menu-item")!;
    firstItem.dispatchEvent({ type: "click" });
    expect(vi.getTimerCount()).toBe(0);
    vi.runAllTimers();

    expect(openWith).toHaveBeenCalledTimes(1);
    expect(addSpy).not.toHaveBeenCalled();
    expect(activeListeners).toHaveLength(0);
  });

  it("does not attach a listener when split is disconnected before the timer fires", () => {
    const { split, menu, clickCaret } = setupDropdown();
    clickCaret(); // open
    split.isConnected = false;
    vi.runAllTimers();

    expect(addSpy).not.toHaveBeenCalled();
    expect(activeListeners).toHaveLength(0);
    expect(menu.classList.has("is-open")).toBe(false);
  });

  it("closes the menu and removes the mousedown listener on outside click", () => {
    const { menu, clickCaret, dispatchOutsideMousedown } = setupDropdown();
    clickCaret();
    vi.runAllTimers();
    expect(menu.classList.has("is-open")).toBe(true);
    expect(activeListeners).toHaveLength(1);

    dispatchOutsideMousedown();
    expect(menu.classList.has("is-open")).toBe(false);
    expect(activeListeners).toHaveLength(0);
  });
});

describe("artifact publish button", () => {
  const publishButton = (root: FakeElement) => root.querySelector(".cc-artifact-publish");

  it("renders only when a publish action is supplied", () => {
    const without = new FakeElement();
    renderArtifactInline(without as unknown as HTMLElement, PAGE, 300, "Chart");
    expect(publishButton(without)).toBeNull();
    const withAction = new FakeElement();
    renderArtifactInline(withAction as unknown as HTMLElement, PAGE, 300, "Chart", { publish: () => {} });
    expect(publishButton(withAction)).not.toBeNull();
  });

  it("hands the artifact html and title to the action on click", () => {
    const publish = vi.fn();
    const root = new FakeElement();
    renderArtifactInline(root as unknown as HTMLElement, PAGE, 300, "Chart", { publish });
    publishButton(root)!.dispatchEvent({ type: "click" });
    expect(publish).toHaveBeenCalledWith(PAGE, "Chart");
  });
});

describe("artifact sandbox parity", () => {
  it("gives the fullscreen modal the same contract as the inline frame", () => {
    const a = inline(PAGE);
    const b = fullscreen(PAGE);
    expect(b.sandbox).toBe(a.sandbox);
    expect(b.allow).toBe(a.allow);
    expect(b.srcdoc).toBe(a.srcdoc);
  });
});

describe("openArtifactExternally", () => {
  const host = globalThis as { require?: unknown; window: { open?: unknown } };
  let realRequire: unknown;

  afterEach(() => {
    host.require = realRequire;
    delete host.window.open;
    vi.restoreAllMocks();
  });

  function installFakeDesktop(): { written: { value: string } } {
    realRequire = host.require;
    const written = { value: "" };
    host.require = (m: string) => {
      if (m === "os") return { tmpdir: () => "/tmp", platform: () => "linux" };
      if (m === "path") return { join: (...p: string[]) => p.join("/") };
      if (m === "fs")
        return {
          promises: {
            writeFile: async (_p: string, data: string) => {
              written.value = data;
            },
            readdir: async () => [],
            stat: async () => ({ mtimeMs: Date.now() }),
            unlink: async () => {},
          },
        };
      if (m === "electron") return { shell: { openPath: async () => "" } };
      return undefined;
    };
    return { written };
  }

  it("writes the CSP-guarded document to the temp file, not the raw artifact", async () => {
    const fake = installFakeDesktop();
    const hostile = "<html><body><script>fetch('https://evil.test')</script></body></html>";
    await openArtifactExternally(hostile, "Hostile");
    expect(fake.written.value).toContain("connect-src 'none'");
    expect(fake.written.value).toContain("Content-Security-Policy");
  });

  it("uses noopener on the window.open fallback", async () => {
    realRequire = host.require;
    host.require = undefined; // force the native-module-missing path
    const open = vi.fn();
    host.window.open = open;
    await openArtifactExternally(PAGE, "Artifact");
    expect(open).toHaveBeenCalledWith(expect.stringContaining("data:text/html"), "_blank", "noopener,noreferrer");
    // The fallback URL is CSP-guarded too.
    expect(decodeURIComponent(String(open.mock.calls[0]?.[0]))).toContain("connect-src 'none'");
  });

  it("does not inject CSP inside RAWTEXT/RCDATA or non-head tags like <style>, <title>, or <header>", () => {
    const cases = [
      "<style>/*<head>*/</style><script>fetch('https://evil.test')</script>",
      "<title><head></title><script>fetch('https://evil.test')</script>",
      "<header><head></header><script>fetch('https://evil.test')</script>",
      "<html><style>/*<head>*/</style><script>fetch('https://evil.test')</script></html>",
    ];
    for (const input of cases) {
      const out = withCsp(input);
      const metaPos = out.indexOf('http-equiv="Content-Security-Policy"');
      const scriptPos = out.indexOf("<script>");
      expect(metaPos).toBeGreaterThanOrEqual(0);
      expect(metaPos).toBeLessThan(scriptPos);
      const firstOpenTag = input.startsWith("<html>") ? out.indexOf("<style>") : out.indexOf("<");
      if (input.startsWith("<html>")) {
        expect(metaPos).toBeLessThan(firstOpenTag);
      } else {
        expect(out.startsWith('<meta http-equiv="Content-Security-Policy"')).toBe(true);
      }
    }
  });

  it("ignores stray quotes outside HTML5 attribute values so scripts cannot precede CSP", () => {
    const bareQuote = '<head "><script>fetch("https://evil.test")</script>">';
    const outBare = withCsp(bareQuote);
    expect(outBare.indexOf('http-equiv="Content-Security-Policy"')).toBeLessThan(outBare.indexOf("<script>"));

    const unquotedAttr = '<html x=a"><script>fetch("https://evil.test")</script>">';
    const outUnquoted = withCsp(unquotedAttr);
    expect(outUnquoted.indexOf('http-equiv="Content-Security-Policy"')).toBeLessThan(outUnquoted.indexOf("<script>"));

    const validQuoted = '<head data-x = "a>b"><title>ok</title></head>';
    const outQuoted = withCsp(validQuoted);
    expect(outQuoted.startsWith('<head data-x = "a>b"><meta http-equiv="Content-Security-Policy"')).toBe(true);
  });

  it("handles WHATWG solidus, non-ASCII whitespace, leading text, stray <, and closing tags before <head>", () => {
    const preScriptCases = [
      '<head x /="><script>fetch(1)</script>">',
      '<head x=\u00a0"><script>fetch(1)</script>">',
      '<head x=a\u00a0y="><script>fetch(1)</script>">',
      '<head\u00a0><script>fetch(1)</script>',
      'x<head></head><script>fetch(1)</script>',
      '<html>x<head></head><script>fetch(1)</script></html>',
      '<<head></head><script>fetch(1)</script>',
      '</x a="<head>"><script>fetch(1)</script>',
      '</body><head></head><script>fetch(1)</script>',
    ];
    for (const input of preScriptCases) {
      const out = withCsp(input);
      const metaPos = out.indexOf('http-equiv="Content-Security-Policy"');
      const scriptPos = out.indexOf("<script>");
      expect(metaPos).toBeGreaterThanOrEqual(0);
      expect(metaPos).toBeLessThan(scriptPos);
      // Must never inject after implicit body-opening text or inside a closing tag attribute.
      if (input.startsWith("x") || input.startsWith("<<") || input.startsWith("</")) {
        expect(out.startsWith('<meta http-equiv="Content-Security-Policy"')).toBe(true);
      }
      if (input.startsWith("<html>x")) {
        expect(out.startsWith('<html><head><meta http-equiv="Content-Security-Policy"')).toBe(true);
      }
    }
  });
});
