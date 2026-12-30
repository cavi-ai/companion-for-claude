import { expect, openSettingsSection, test } from "./fixtures";
import { setRightSidebarWidth } from "./rig/pageOps";
import { modelLabel } from "../src/claude/models";

const MODELS = ["mlx-community/Qwen3-8B-4bit", "lmstudio/gemma-3-12b"];

const openChat = async (page: import("@playwright/test").Page): Promise<void> => {
  await page.evaluate(async () => {
    const app = (window as unknown as { app: { commands: { executeCommandById(id: string): Promise<void> } } }).app;
    await app.commands.executeCommandById("claude-companion:open-chat");
  });
};

// The reported bug: an OpenAI-compatible endpoint (LM Studio et al.) is configured
// with a host but no model id, so nothing appeared in the chat model picker.
test("the chat picker lists every model the local endpoint serves", async ({ rig }) => {
  const harness = await rig.reset({ endpointModels: MODELS });
  const { page } = harness;
  try {
    await openChat(page);
    const chat = page.locator(".cc-chat-root");
    const select = chat.locator(".cc-ctl-model .cc-ctl-select");
    await expect(select).toBeHidden();
    await chat.locator(".cc-model").click();
    const chooser = page.locator(".cc-model-picker");
    const endpoints = chooser.locator('[data-backend="custom"] .cc-model-option');
    await expect(endpoints).toHaveCount(MODELS.length);
    for (const model of MODELS) {
      await expect(chooser.locator(`[data-model-value="custom:${model}"]`)).toBeVisible();
    }
    await chooser.locator(`[data-model-value="custom:${MODELS[0]}"]`).click();
    await expect(chat.locator(".cc-model-backend")).toHaveText("Endpoint");
    await expect(chat.getByRole("button", { name: `Choose model and backend: Endpoint · ${modelLabel(MODELS[0]!)}`, exact: true })).toBeVisible();

    // The duplicate picker is available when the pane has room for the full rail.
    await setRightSidebarWidth(page, 768);
    await expect(select).toBeVisible();

    const group = select.locator('optgroup[label="Endpoint"]');
    await expect(group).toHaveCount(1, { timeout: 10_000 });
    await expect(group.locator("option")).toHaveCount(MODELS.length);
    for (const model of MODELS) {
      await expect(group.locator("option", { hasText: model })).toHaveCount(1);
    }

    // Picking one routes chat at the endpoint and records the id, so the header
    // label and the picker agree instead of only the header updating.
    await select.selectOption(`custom:${MODELS[1]}`);
    // The header shows the formatted label; the picker keeps the raw id.
    await expect(chat.locator(".cc-model-text")).toHaveText(modelLabel(MODELS[1]!));
    await expect(chat.getByRole("button", { name: `Choose model and backend: Endpoint · ${modelLabel(MODELS[1]!)}`, exact: true })).toBeVisible();
    // It records the choice, not just the live DOM: survives a plugin restart.
    await harness.reloadPlugin();
    await openChat(page);
    await expect(chat.locator(".cc-model-backend")).toHaveText("Endpoint");
    await expect(chat.locator(".cc-model-text")).toHaveText(modelLabel(MODELS[1]!));
    await expect(chat.getByRole("button", { name: `Choose model and backend: Endpoint · ${modelLabel(MODELS[1]!)}`, exact: true })).toBeVisible();
    await setRightSidebarWidth(page, 768);
    await expect(select).toBeVisible();
    await expect(select).toHaveValue(`custom:${MODELS[1]}`);
  } finally {
    await harness.close();
  }
});

test("a narrow picker wraps long IDs and filters repeated endpoint models", async ({ rig }, info) => {
  const long = "namespace/a-very-long-model-identifier-with-an-unbroken-0123456789012345678901234567890123456789:latest";
  const harness = await rig.reset({ endpointModels: [long, long], settingsOverride: { openaiCompatModel: "saved:stable" } });
  const { page } = harness;
  const original = page.viewportSize() ?? await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
  try {
    await page.setViewportSize({ width: 375, height: 620 });
    await openChat(page);
    const chat = page.locator(".cc-chat-root");
    await chat.locator(".cc-model").click();
    const picker = page.locator(".cc-model-picker");
    const search = picker.getByRole("searchbox");
    await search.fill("Endpoint");
    const results = picker.locator(".cc-model-option:visible");
    await expect(results).toHaveCount(2);
    await expect(results).toHaveText(["saved:stable", long]);
    await expect(picker.locator(".cc-model-groups")).toBeVisible();
    expect(await picker.locator(".cc-model-groups").evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
    await picker.screenshot({ path: info.outputPath("models-narrow.png"), animations: "disabled" });
    await search.fill("nonexistent-model");
    await expect(picker.getByText("No matching models")).toBeVisible();
    await search.fill(":latest");
    await search.press("ArrowDown");
    await expect(results).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(chat.locator(".cc-model-backend")).toHaveText("Endpoint");
    await expect(chat.locator(".cc-model-text")).toHaveText(modelLabel(long));
  } finally {
    await page.setViewportSize(original);
    await harness.close();
  }
});

test("Detect retains a saved endpoint model when discovery reports other IDs repeatedly", async ({ rig }) => {
  const harness = await rig.reset({ endpointModels: ["other", "other"], settingsOverride: { openaiCompatModel: "saved:stable" } });
  try {
    const page = await openSettingsSection(harness, "Local models");
    const field = page.locator(".setting-item:visible", { hasText: "Endpoint model" }).first();
    await field.locator("button").filter({ hasText: "Detect" }).click();
    const dropdown = field.locator("select:not(.is-measuring)");
    await expect(dropdown).toHaveValue("saved:stable");
    await expect(dropdown.locator("option")).toHaveText(["saved:stable", "other"]);
  } finally {
    await harness.close();
  }
});

test("Detect fills the endpoint model dropdown in settings", async ({ rig }) => {
  const harness = await rig.reset({ endpointModels: MODELS });
  const { page } = harness;
  try {
    const settingsPage = await openSettingsSection(harness, "Local models");
    const tab = settingsPage.locator(".vertical-tab-content-container .vertical-tab-content").last();
    await expect(tab).toBeVisible();
    await expect(tab.locator(".setting-item:visible").first()).toBeVisible({ timeout: 10_000 });
    const local = tab.locator(".setting-item", { hasText: "Endpoint model" }).first();
    await expect(local).toBeVisible({ timeout: 10_000 });

    // Before Detect the field is free text — the endpoint's ids are unknown.
    await expect(local.locator("select:not(.is-measuring)")).toHaveCount(0);
    // setTooltip puts the tooltip on aria-label, so the button's accessible name
    // is not "Detect" — match its text.
    await local.locator("button").filter({ hasText: "Detect" }).click();

    // Skip Obsidian 1.13's hidden measuring twin; it is not the control.
    const dropdown = local.locator("select:not(.is-measuring)");
    await expect(dropdown).toHaveCount(1, { timeout: 10_000 });
    for (const model of MODELS) {
      await expect(dropdown.locator("option", { hasText: model })).toHaveCount(1);
    }
    // Detect selects nothing; the choice is the user's.
    await expect(dropdown).toHaveValue("");
    await expect(dropdown.locator("option:checked")).toHaveText("Choose a model…");
    await dropdown.selectOption(MODELS[1]!);
    await expect(dropdown).toHaveValue(MODELS[1]!);
  } finally {
    await harness.close();
  }
});
