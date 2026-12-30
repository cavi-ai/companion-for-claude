import { expect, test } from "./fixtures";
import type { ActivityStore } from "../src/activity/store";

const LONG = "p-e-wheretic reverse engineering a very long clipped article title";

test("the mobile Inbox spaces its actions and keeps Activity readable inside the sidebar", async ({ rig }, testInfo) => {
  const { page } = await rig.reset({
    settingsOverride: { sourceCaptureEnabled: true, sourceEnrichOnCreate: false, sourceCaptureConsent: "allow" },
    extraFiles: {
      "Library/Filed clip.md": "---\ntitle: Filed clip\ntype: article\nsource_enriched: true\n---\nBody.\n",
    },
  });
  await page.setViewportSize({ width: 393, height: 852 });
  await page.evaluate(async () => {
    document.body.classList.add("is-mobile", "is-phone");
    const sidebar = document.querySelector<HTMLElement>(".workspace-split.mod-right-split")!;
    for (const [name, value] of Object.entries({
      display: "flex", position: "fixed", inset: "0 0 0 63px", width: "calc(100vw - 63px)", "min-width": "0", "z-index": "100", overflow: "hidden",
    })) sidebar.style.setProperty(name, value, "important");
    const { app } = window as unknown as { app: {
      commands: { executeCommandById(id: string): Promise<void> };
      plugins: { plugins: Record<string, { activity: ActivityStore }> };
    } };
    await app.commands.executeCommandById("claude-companion:open-source-inbox");
    const store = app.plugins.plugins["claude-companion"]!.activity;
    store.start({ kind: "vault-task", title: "Organizing a collection of research clippings from the Source Inbox", total: 8 });
  });

  const inbox = page.locator(".cc-inbox-view:visible").first();
  const setup = inbox.getByRole("button", { name: "Set up Web Clipper" });
  const themes = inbox.getByRole("button", { name: "Find research themes…" });
  await expect(setup).toBeVisible();
  await expect(themes).toBeVisible();
  const spacing = await inbox.evaluate((pane) => {
    const box = (selector: string) => pane.querySelector(selector)!.getBoundingClientRect();
    return box(".cc-inbox-themes-run").top - box(".cc-inbox-clipper-setup").bottom;
  });
  expect.soft(spacing).toBeGreaterThanOrEqual(8);

  const activity = inbox.getByRole("button", { name: /^Activity: 1 task/ });
  const trigger = await activity.evaluate((button) => {
    const box = (selector: string) => button.querySelector(selector)!.getBoundingClientRect();
    const icon = box(".cc-activity-indicator-icon");
    const label = box(".cc-activity-indicator-title");
    const count = box(".cc-activity-indicator-count");
    const center = ({ top, height }: DOMRect) => top + height / 2;
    return { height: button.getBoundingClientRect().height, iconGap: label.left - icon.right, countGap: count.left - label.right,
      iconOffset: Math.abs(center(label) - center(icon)), countOffset: Math.abs(center(label) - center(count)) };
  });
  expect.soft(trigger.height).toBeGreaterThanOrEqual(44);
  expect.soft(trigger.iconGap).toBeGreaterThanOrEqual(4);
  expect.soft(trigger.iconGap).toBeLessThanOrEqual(12);
  expect.soft(trigger.countGap).toBeGreaterThanOrEqual(4);
  expect.soft(trigger.countGap).toBeLessThanOrEqual(12);
  expect.soft(trigger.iconOffset).toBeLessThan(2);
  expect.soft(trigger.countOffset).toBeLessThan(2);
  const options = inbox.getByRole("button", { name: "Quick options for Source Inbox" });
  expect.soft(await options.evaluate((button) => {
    const sidebar = button.closest(".workspace-split.mod-right-split")!.getBoundingClientRect();
    return sidebar.right - button.getBoundingClientRect().right;
  })).toBeGreaterThanOrEqual(8);

  await activity.click();
  const drawer = inbox.getByRole("region", { name: "Companion activity details" });
  const close = drawer.getByRole("button", { name: "Close activity" });
  const summary = drawer.locator(".cc-activity-summary");
  await expect(summary).toHaveText("Organizing a collection of research clippings from the Source Inbox");
  await page.screenshot({ path: testInfo.outputPath("source-inbox-activity.png") });
  for (const width of [393, 320]) {
    await page.setViewportSize({ width, height: 852 });
    await expect.poll(async () => {
      return drawer.evaluate((panel) => {
        const pane = panel.closest(".cc-inbox-view")!;
        const sidebar = pane.closest(".workspace-split.mod-right-split")!.getBoundingClientRect();
        const frame = pane.getBoundingClientRect();
        const box = panel.getBoundingClientRect();
        const header = pane.querySelector(".cc-companion-chrome")!.getBoundingClientRect();
        const button = panel.querySelector(".cc-pane-popover-close")!.getBoundingClientRect();
        return {
          inside: box.left >= Math.max(frame.left, sidebar.left) + 6 && box.right <= Math.min(frame.right, sidebar.right) - 6,
          belowHeader: box.top >= header.bottom,
          touchSize: button.height >= 44,
        };
      });
    }).toEqual({ inside: true, belowHeader: true, touchSize: true });
  }
  await summary.click();
  await expect(drawer.locator(".cc-activity-state")).toHaveText("0% complete");
  await close.click();
  await expect(activity).toBeFocused();
});

test("keyboard dismissal of the final Inbox activity keeps focus after refresh", async ({ rig }) => {
  const { page } = await rig.reset({
    settingsOverride: { sourceCaptureEnabled: true, sourceEnrichOnCreate: false, sourceCaptureConsent: "allow" },
    extraFiles: { "Clippings/Pending clip.md": "---\nsource: https://example.com/article\n---\nBody.\n" },
  });
  const batchId = "source-enrichment:inbox-batch";
  await page.evaluate(async (id) => {
    const { app } = window as unknown as { app: {
      commands: { executeCommandById(id: string): Promise<void> };
      plugins: { plugins: Record<string, { activity: ActivityStore }> };
    } };
    const store = app.plugins.plugins["claude-companion"]!.activity;
    store.start({ id, kind: "source-enrichment", title: "Enrich Inbox", total: 1 });
    await app.commands.executeCommandById("claude-companion:open-source-inbox");
  }, batchId);

  const inbox = page.locator(".cc-inbox-view:visible").first();
  const enrichAll = inbox.getByRole("button", { name: "Enrich all", exact: true });
  await expect(enrichAll).toBeDisabled();
  await page.evaluate((id) => {
    const { app } = window as unknown as { app: { plugins: { plugins: Record<string, { activity: ActivityStore }> } } };
    app.plugins.plugins["claude-companion"]!.activity.fail(id, { failed: 1 });
  }, batchId);
  await expect(enrichAll).toBeEnabled();

  const activity = inbox.getByRole("button", { name: /^Activity: 1 task/ });
  await activity.focus();
  await page.keyboard.press("Enter");
  const drawer = inbox.getByRole("region", { name: "Companion activity details" });
  await drawer.locator(".cc-activity-summary").focus();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  const dismiss = drawer.getByRole("button", { name: "Dismiss Enrich Inbox activity" });
  await expect(dismiss).toBeFocused();
  const count = await inbox.locator(".cc-inbox-count").elementHandle();
  await page.keyboard.press("Enter");

  await expect(activity).toHaveCount(0);
  await expect.poll(() => count.evaluate(element => element.isConnected)).toBe(false);
  await expect(inbox.getByRole("button", { name: "Quick options for Source Inbox" })).toBeFocused();
});

test("the Inbox enrichment rows keep their own fills and fit a phone-width sidebar", async ({ rig }) => {
  const { page } = await rig.reset({
    settingsOverride: { sourceCaptureEnabled: true, sourceEnrichOnCreate: false, sourceCaptureConsent: "allow" },
    extraFiles: {
      [`Clippings/${LONG}.md`]: "---\nsource: https://example.com/a\n---\nClipped body.\n",
      "Clippings/Typed clip.md": "---\ntitle: Typed clip\ntype: article\nsource_enriched: true\n---\n# Typed clip\n\nBody.\n",
    },
  });
  await page.setViewportSize({ width: 320, height: 900 });
  await page.evaluate(async () => {
    document.body.classList.add("is-mobile", "is-phone");
    const rightSplit = document.querySelector<HTMLElement>(".workspace-split.mod-right-split");
    if (!rightSplit) throw new Error("Right sidebar is missing");
    for (const [name, value] of [["display", "flex"], ["position", "fixed"], ["inset", "0"], ["width", "100vw"], ["min-width", "0"], ["z-index", "100"]]) {
      rightSplit.style.setProperty(name!, value!, "important");
    }
    await (window as unknown as { app: { commands: { executeCommandById(id: string): Promise<void> } } })
      .app.commands.executeCommandById("claude-companion:open-source-inbox");
  });
  const inbox = page.locator(".cc-inbox-view:visible").first();
  const row = inbox.locator(".cc-inbox-list .cc-inbox-row", { hasText: "p-e-wheretic" });
  await expect(row.locator(".cc-inbox-enrichment-status")).toHaveText("Ready");

  const styles = await inbox.evaluate((root) => {
    const style = (selector: string) => getComputedStyle(root.querySelector(selector)!);
    return {
      open: { background: style(".cc-inbox-open").backgroundColor, shadow: style(".cc-inbox-open").boxShadow },
      enrich: style("button.cc-inbox-enrich").backgroundColor,
      enrichAll: style(".cc-inbox-enrich-all").backgroundColor,
      clay: style(".cc-inbox-type").color,
      organize: style(".cc-inbox-organize").backgroundColor,
    };
  });
  expect(styles.open).toEqual({ background: "rgba(0, 0, 0, 0)", shadow: "none" });
  expect(styles.enrich).toBe("rgba(0, 0, 0, 0)");
  expect(styles.organize).toBe("rgba(0, 0, 0, 0)");
  expect(styles.enrichAll).toBe(styles.clay);

  const [count, backend, enrichAll] = await Promise.all([".cc-inbox-count", ".cc-inbox-backend", ".cc-inbox-enrich-all"].map((s) => inbox.locator(s).boundingBox()));
  expect(count!.height).toBeLessThan(30);
  expect(backend!.y).toBeGreaterThanOrEqual(Math.max(count!.y + count!.height, enrichAll!.y + enrichAll!.height) - 1);

  const rowBox = (await row.boundingBox())!;
  for (const child of await row.locator(":scope > *").all()) {
    const box = (await child.boundingBox())!;
    expect(box.x + box.width).toBeLessThanOrEqual(rowBox.x + rowBox.width + 1);
  }
  await expect.poll(async () => await row.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
});

test("invalid clip properties stay readable and can be corrected before retry", async ({ rig }) => {
  const path = `Clippings/${LONG}.md`;
  const malformed = "---\ntitle: [broken\n---\n\nBody.  \n";
  const { page } = await rig.reset({
    settingsOverride: { sourceCaptureEnabled: true, sourceEnrichOnCreate: false, sourceCaptureConsent: "allow" },
    extraFiles: { [path]: malformed },
    providerReply: [{ match: "/./", replies: [JSON.stringify({ title: "Corrected clip", site: "Example", summary: "A concise summary." })] }],
  });
  await page.evaluate(async () => {
    const app = (window as unknown as { app: { commands: { executeCommandById(id: string): Promise<void> } } }).app;
    await app.commands.executeCommandById("claude-companion:open-source-inbox");
  });
  const inbox = page.locator(".cc-inbox-view:visible").first();
  const row = inbox.locator(".cc-inbox-row", { hasText: LONG });
  await row.getByRole("button", { name: `Enrich ${LONG}`, exact: true }).click();
  await expect(row.locator(".cc-inbox-enrichment-error")).toContainText("Open the note and fix its opening YAML properties block, then retry.");
  expect(await rig.providerRequests()).toBe(0);

  const sidebarStyle = await page.locator(".workspace-split.mod-right-split").getAttribute("style");
  const viewport = page.viewportSize();
  for (const width of [320, 900]) {
    await page.setViewportSize({ width, height: 900 });
    await page.evaluate(() => {
      const sidebar = document.querySelector<HTMLElement>(".workspace-split.mod-right-split")!;
      for (const [name, value] of Object.entries({ display: "flex", position: "fixed", inset: "0", width: "100vw", "min-width": "0", "z-index": "100" })) {
        sidebar.style.setProperty(name, value, "important");
      }
    });
    const bounds = await row.evaluate((element) => {
      const name = element.querySelector(".cc-inbox-open")!.getBoundingClientRect();
      const error = element.querySelector(".cc-inbox-enrichment-error")!.getBoundingClientRect();
      return { overflow: element.scrollWidth - element.clientWidth, nameWidth: name.width, nameBottom: name.bottom, errorTop: error.top };
    });
    expect(bounds.overflow).toBeLessThanOrEqual(1);
    expect(bounds.nameWidth).toBeGreaterThan(100);
    expect(bounds.errorTop).toBeGreaterThanOrEqual(bounds.nameBottom);
  }

  await page.locator(".workspace-split.mod-right-split").evaluate((element, style) => { element.setAttribute("style", style ?? ""); }, sidebarStyle);
  if (viewport) await page.setViewportSize(viewport);
  await row.locator(".cc-inbox-open").click();
  const before = await page.evaluate(async (path) => {
    const app = (window as unknown as { app: { workspace: { getActiveFile(): { path: string } | null }; vault: { getAbstractFileByPath(path: string): unknown; read(file: unknown): Promise<string>; modify(file: unknown, content: string): Promise<void> } } }).app;
    if (app.workspace.getActiveFile()?.path !== path) throw new Error("The failed note did not open");
    const file = app.vault.getAbstractFileByPath(path);
    return app.vault.read(file);
  }, path);
  expect(before).toBe(malformed);
  const editor = page.locator(".markdown-source-view:visible .cm-content");
  await editor.click();
  await editor.press("ControlOrMeta+A");
  await page.keyboard.insertText("---\nsource: https://example.com/article\n---\n\nBody.  \n");
  await row.getByRole("button", { name: `Enrich ${LONG}`, exact: true }).click();
  await expect(inbox.locator(".cc-inbox-typed")).toContainText(LONG);
  expect(await rig.providerRequests()).toBe(1);
});
