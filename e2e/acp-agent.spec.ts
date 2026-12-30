import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { dismissSettingsSurface, expect, openSettingsSection, test } from "./fixtures";

type AppWindow = { app: { commands: { executeCommandById(id: string): Promise<void> } } };

test("a configured ACP agent answers a chat turn and runs an action only after it is allowed", async ({ rig }, testInfo) => {
  const command = "acp-agent --acp";
  const { page } = await rig.reset({ fakeClaudeCode: true, settingsOverride: { chatBackend: "acp-cli", acpCommand: command, agentAllowWrites: true } });
  const settings = await openSettingsSection(rig, "Provider & model");
  const commandInput = settings.getByRole("textbox", { name: "ACP agent command", exact: true });
  const row = settings.locator(".setting-item").filter({ has: commandInput });
  await expect(commandInput).toHaveValue("");
  await commandInput.fill(command);
  await row.getByRole("button", { name: "Save & check", exact: true }).click();
  await expect(row.locator(".cc-conn-status")).toContainText("answers as an ACP agent");
  await dismissSettingsSurface(settings);
  if (settings !== page && !settings.isClosed()) await settings.close();
  await page.bringToFront();

  await page.evaluate(() => (window as unknown as AppWindow).app.commands.executeCommandById("claude-companion:new-chat-tab"));
  const chat = page.locator(".cc-chat-root");
  const send = () => chat.getByRole("button", { name: /^Send(?: message)?$/ }).click();
  await expect(chat.locator(".cc-model-backend")).toContainText("ACP agent");

  await chat.locator(".cc-input").fill("Say hello.");
  await send();
  await expect(chat.locator(".cc-assistant .cc-body").last()).toHaveText("pong from the agent");

  await chat.locator(".cc-input").fill("Please list the folder.");
  await send();
  const dialog = page.locator(".cc-write-confirm");
  await expect(dialog.locator(".cc-write-preview")).toContainText("ls -la");
  await expect(dialog.getByRole("button")).toHaveText(["Allow", "Deny"]);
  await page.screenshot({ path: testInfo.outputPath("acp-permission.png") });
  await dialog.getByRole("button", { name: "Allow", exact: true }).click();
  await expect(chat.locator(".cc-assistant .cc-body").last()).toHaveText("pong from an approved action");

  const log = (await readFile(join(dirname(rig.argvLog), "acp-agent.log"), "utf8")).trim().split("\n").map((line) => JSON.parse(line) as { method?: string; params?: { mcpServers?: { url: string }[] } });
  const session = log.find((message) => message.method === "session/new");
  expect(session?.params?.mcpServers?.[0]?.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
  expect(await rig.providerRequests()).toBe(0);
});
