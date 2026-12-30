import { afterEach, describe, expect, it, vi } from "vitest";
import { FakeElement } from "obsidian";
import { panePopoverBounds, PanePopover } from "../../src/view/panePopover";

const rect = (left: number, top: number, right: number, bottom: number) => ({ left, top, right, bottom, width: right - left, height: bottom - top });
const mounted: PanePopover[] = [];
afterEach(() => { mounted.splice(0).forEach((popover) => popover.dispose()); vi.unstubAllGlobals(); });

function setup() {
  const doc = Object.assign(new FakeElement("document"), { body: new FakeElement("body"), activeElement: null as unknown });
  const pane = doc.body.createDiv({ cls: "cc-chat-root" });
  pane.rect = rect(700, 30, 1020, 760);
  const header = pane.createDiv({ cls: "cc-header" }); header.rect = rect(700, 30, 1020, 120);
  const feedback = pane.createDiv({ cls: "cc-feedback-host" }); feedback.rect = rect(700, 120, 1020, 170);
  const composer = pane.createDiv({ cls: "cc-composer" }); composer.rect = rect(700, 600, 1020, 760);
  const anchor = header.createEl("button"); anchor.rect = rect(950, 38, 1010, 80); anchor.ownerDocument = doc;
  const panel = pane.createDiv();
  vi.stubGlobal("activeDocument", doc);
  vi.stubGlobal("activeWindow", { innerWidth: 1280, innerHeight: 800, addEventListener: vi.fn(), removeEventListener: vi.fn() });
  const onDismiss = vi.fn();
  const popover = new PanePopover({ anchor: anchor as never, panel: panel as never, onDismiss }); mounted.push(popover);
  return { doc, pane, anchor, panel, onDismiss, popover, header, composer, feedback };
}

describe("pane-owned popovers", () => {
  it("clamps to the pane below all header feedback and above the composer", () => {
    expect(panePopoverBounds({ pane: rect(700, 30, 1020, 760), anchor: rect(950, 38, 1010, 80), headerBottom: 120, feedbackBottom: 170, composerTop: 600, viewportWidth: 1280, viewportHeight: 800 }))
      .toEqual({ left: 708, top: 174, width: 304, maxHeight: 418 });
  });

  it("repositions when pane/header/feedback/composer resize and releases observers", () => {
    const observe = vi.fn(); const disconnect = vi.fn(); let resize!: () => void;
    vi.stubGlobal("ResizeObserver", class { constructor(callback: () => void) { resize = callback; } observe = observe; disconnect = disconnect; });
    const { panel, feedback, popover } = setup();
    expect(panel.style.top).toBe("144px"); expect(panel.style["max-height"]).toBe("418px");
    feedback.rect.bottom = 210; resize();
    expect(panel.style.top).toBe("184px"); expect(observe).toHaveBeenCalledTimes(5);
    popover.dispose(); popover.dispose(); expect(disconnect).toHaveBeenCalledOnce();
  });

  it("dismisses outside without moving focus and restores the trigger on Escape", () => {
    const { doc, panel, anchor, onDismiss, popover } = setup();
    doc.dispatchEvent({ type: "mousedown", target: panel }); expect(onDismiss).not.toHaveBeenCalled();
    doc.dispatchEvent({ type: "mousedown", target: new FakeElement("button") });
    expect(onDismiss).toHaveBeenLastCalledWith("outside"); expect(anchor.getAttribute("data-focused")).toBeNull();
    popover.dispose();
    doc.dispatchEvent({ type: "keydown", key: "Escape", preventDefault: vi.fn() });
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it("replaces only another surface in its own pane", () => {
    const { pane, anchor, onDismiss } = setup();
    const second = new PanePopover({ anchor: anchor as never, panel: pane.createDiv() as never, onDismiss: vi.fn() }); mounted.push(second);
    expect(onDismiss).toHaveBeenCalledWith("replace");
    const other = setup(); expect(other.onDismiss).not.toHaveBeenCalled();
  });
  it("keeps a page view's popover in its own pane when a hidden chat sits elsewhere in the window", () => {
    const doc = Object.assign(new FakeElement("document"), { body: new FakeElement("body"), activeElement: null as unknown });
    const hiddenChat = doc.body.createDiv({ cls: "cc-chat-root" });
    hiddenChat.rect = rect(0, 0, 0, 0);
    hiddenChat.createDiv({ cls: "cc-header" }).rect = rect(0, 0, 0, 0);
    hiddenChat.createDiv({ cls: "cc-composer" }).rect = rect(0, 0, 0, 0);
    const page = doc.body.createDiv({ cls: "cc-inbox-view cc-companion-pane" });
    page.rect = rect(1700, 50, 2400, 1500);
    const chrome = page.createEl("header", { cls: "cc-companion-chrome" });
    chrome.rect = rect(1710, 60, 2390, 110);
    const anchor = chrome.createEl("button"); anchor.rect = rect(2190, 62, 2300, 100); anchor.ownerDocument = doc;
    const panel = new FakeElement("div");
    vi.stubGlobal("activeDocument", doc);
    vi.stubGlobal("activeWindow", { innerWidth: 2410, innerHeight: 1512, addEventListener: vi.fn(), removeEventListener: vi.fn() });
    const popover = new PanePopover({ anchor: anchor as never, panel: panel as never, onDismiss: vi.fn() }); mounted.push(popover);
    expect(popover.owner).toBe(page);
    expect(panel.style.position).toBe("absolute");
    expect(panel.style.top).toBe("64px");
    expect(panel.style["max-height"]).toBe("1378px");
  });

  it("Escape affects only the pane that owns the keyboard target", () => {
    const { doc, onDismiss } = setup();
    const otherPane = doc.body.createDiv({ cls: "cc-chat-root" });
    otherPane.rect = rect(10, 30, 330, 760);
    const otherAnchor = otherPane.createEl("button"); otherAnchor.ownerDocument = doc;
    const otherPanel = otherPane.createDiv(); const dismissOther = vi.fn();
    mounted.push(new PanePopover({ anchor: otherAnchor as never, panel: otherPanel as never, onDismiss: dismissOther }));
    doc.dispatchEvent({ type: "keydown", key: "Escape", target: otherPanel, preventDefault: vi.fn(), stopPropagation: vi.fn() });
    expect(onDismiss).not.toHaveBeenCalled(); expect(dismissOther).toHaveBeenCalledWith("escape");
  });

  it("places the Activity drawer below the populated Research Desk header", () => {
    const { doc } = setup();
    const desk = doc.body.createDiv({ cls: "cc-research-desk cc-companion-pane" });
    desk.rect = rect(20, 50, 680, 750);
    const header = desk.createEl("header", { cls: "cc-desk-header" });
    header.rect = rect(30, 60, 670, 185);
    const chrome = header.createDiv({ cls: "cc-desk-header-row cc-companion-chrome" });
    chrome.rect = rect(30, 60, 670, 105);
    const anchor = chrome.createEl("button"); anchor.rect = rect(590, 65, 650, 95); anchor.ownerDocument = doc;
    header.createEl("h2", { text: "Lunar research" });
    header.createEl("p", { cls: "cc-desk-question", text: "What did the samples show?" });
    const panel = new FakeElement("div");
    mounted.push(new PanePopover({ anchor: anchor as never, panel: panel as never, onDismiss: vi.fn() }));
    expect(panel.style.top).toBe("139px");
  });

  it("keeps the drawer inside the visible part of a clipped sidebar", () => {
    const { doc } = setup();
    const sidebar = Object.assign(doc.body.createDiv(), { rect: rect(63, 50, 393, 810), clientWidth: 330, clientHeight: 760 });
    const pane = sidebar.createDiv({ cls: "cc-companion-pane" });
    pane.rect = rect(0, 50, 393, 852);
    const header = pane.createEl("header", { cls: "cc-companion-chrome" });
    header.rect = rect(75, 60, 381, 136);
    const anchor = header.createEl("button"); anchor.rect = rect(75, 92, 190, 136); anchor.ownerDocument = doc;
    const panel = new FakeElement("div");
    vi.stubGlobal("activeWindow", {
      innerWidth: 393, innerHeight: 852, addEventListener: vi.fn(), removeEventListener: vi.fn(),
      getComputedStyle: (element: unknown) => element === sidebar ? { overflowX: "hidden", overflowY: "hidden" } : { overflowX: "visible", overflowY: "visible" },
    });

    mounted.push(new PanePopover({ anchor: anchor as never, panel: panel as never, onDismiss: vi.fn() }));

    expect(panel.style.left).toBe("71px");
    expect(panel.style.width).toBe("314px");
    expect(panel.style["max-height"]).toBe("662px");
  });

  it("reserves the full drawer header when a short pane would clip the Close control", () => {
    const { pane, anchor, feedback } = setup();
    pane.rect = rect(700, 30, 1020, 228);
    feedback.rect = rect(700, 120, 1020, 210);
    const panel = pane.createDiv();
    const header = panel.createDiv({ cls: "cc-pane-popover-header" });
    header.rect = rect(708, 0, 1012, 52);
    vi.stubGlobal("activeWindow", {
      innerWidth: 1280, innerHeight: 800, addEventListener: vi.fn(), removeEventListener: vi.fn(),
      getComputedStyle: () => ({ paddingTop: "8px", paddingBottom: "8px", borderTopWidth: "1px", borderBottomWidth: "1px" }),
    });

    mounted.push(new PanePopover({ anchor: anchor as never, panel: panel as never, onDismiss: vi.fn() }));

    expect(panel.style.top).toBe("120px");
    expect(panel.style["max-height"]).toBe("70px");
  });

});
