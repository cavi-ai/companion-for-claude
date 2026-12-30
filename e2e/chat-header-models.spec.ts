import { expect, test } from "./fixtures";
import { setRightSidebarWidth } from "./rig/pageOps";

test("the model picker and composer each list a Claude model once and retain the selected connection", async ({ rig }, info) => {
  const harness = await rig.reset({ claudeCli: true, settingsOverride: { model: "claude-sonnet-5-5", claudeCodeModel: "claude-sonnet-5-5" } });
  const { page } = harness;
  try {
    await page.evaluate(() => (window as unknown as { app: { commands: { executeCommandById(id: string): Promise<void> } } }).app.commands.executeCommandById("claude-companion:open-chat"));
    const chat = page.locator(".cc-chat-root");
    await chat.locator(".cc-model").click();
    const picker = page.locator(".cc-model-picker");
    const search = picker.getByRole("searchbox");
    await expect(search).toBeFocused();
    await expect(picker.getByText("Claude Sonnet 5.5", { exact: true })).toHaveCount(1);
    await picker.screenshot({ path: info.outputPath("models.png"), animations: "disabled" });
    await search.fill("opus 4.6");
    await expect(picker.locator(".cc-model-option:visible")).toHaveCount(1);
    await search.press("Enter");
    await expect(chat.locator(".cc-model-text")).toHaveText("Claude Opus 4.6");
    await expect(chat.locator(".cc-model-backend")).toHaveText("Claude Code");
    await setRightSidebarWidth(page, 768);
    const select = chat.locator(".cc-ctl-model select");
    await expect(select).toBeVisible();
    await expect(select).toHaveValue("claude-cli:claude-opus-4-6");
    await expect(select.getByText("Claude Opus 4.6", { exact: true })).toHaveCount(1);
    await select.selectOption("claude:claude-sonnet-5-5");
    await expect(chat.locator(".cc-model-backend")).toHaveText("API");
    await expect(select).toHaveValue("claude:claude-sonnet-5-5");
    await select.selectOption("auto:claude-sonnet-5-5");
    await expect(chat.locator(".cc-model-backend")).toContainText("Auto");
    await select.selectOption("claude-cli:claude-opus-4-6");
    await expect(select).toHaveValue("claude-cli:claude-opus-4-6");
  } finally {
    await harness.close();
  }
});

test("model picker separates backends and preserves the chosen route", async ({ rig }) => {
  const harness = await rig.reset({ claudeCli: true, settingsOverride: { model: "claude-sonnet-5-5", claudeCodeModel: "claude-sonnet-5-5" } });
  try {
    await harness.page.evaluate(async () => {
      await (window as unknown as { app: { commands: { executeCommandById(id: string): Promise<void> } } }).app.commands.executeCommandById("claude-companion:open-chat");
    });
    const header = harness.page.locator(".cc-chat-root .cc-header");
    const chip = header.locator(".cc-model");
    await expect(chip).toHaveJSProperty("tagName", "BUTTON");
    await expect(chip.locator("button")).toHaveCount(0);
    await expect(header.locator(".cc-model-backend")).toContainText("Claude Code");
    await expect(header.getByRole("button", { name: "Sessions", exact: true })).toBeVisible();
    await chip.click();
    const chooser = harness.page.locator(".cc-model-picker");
    const claude = chooser.locator('[data-backend="claude"]');
    await expect(claude.getByText("Claude Opus 5.5", { exact: true })).toBeVisible();
    await expect(claude.getByText("Claude Opus 4.6", { exact: true })).toBeVisible();
    await expect(claude.getByText("Claude Fable 5.1", { exact: true })).toBeVisible();
    await expect(claude.getByText("Claude Sonnet 5.5", { exact: true })).toBeVisible();
    await expect(chooser.getByText("Claude Sonnet 5", { exact: true })).toHaveCount(0);
    await expect(chooser.getByText("Claude Opus 5", { exact: true })).toHaveCount(0);
    await expect(chooser.getByText("Claude Fable 5", { exact: true })).toHaveCount(0);
    await expect(chooser.getByRole("button", { name: "Configure models…", exact: true })).toBeVisible();
    await chooser.locator(`[data-model-value="claude:claude-sonnet-5-5"]`).click();
    await expect(header.locator(".cc-model-backend")).toHaveText("API");
    await chip.click();
    await chooser.locator(`[data-model-value="claude-cli:claude-sonnet-5-5"]`).click();
    await expect(header.locator(".cc-model-backend")).toHaveText("Claude Code");

  } finally {
    await harness.close();
  }
});
