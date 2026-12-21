import { expect, openSettingsSection, test } from "./fixtures";
import { closeServer, startEmbedStub } from "./rig/stubs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

test("rebuild settings show embedding progress and save the indexed notes", async ({ rig }) => {
  const notes = Object.fromEntries(Array.from({ length: 5 }, (_, i) =>
    [`Progress-${i}.md`, `Note ${i}\n\n${"word ".repeat(700)}`]));
  const endpoint = await startEmbedStub(400);
  try {
    await rig.reset({
      embedStub: true,
      extraFiles: notes,
      settingsOverride: { ollamaHost: `http://127.0.0.1:${endpoint.port}` },
    });
    const settings = await openSettingsSection(rig, "Semantic search");
    const row = settings.locator(".setting-item:visible", { hasText: "Rebuild index" }).first();
    await row.getByRole("button", { name: "Rebuild", exact: true }).click();
    const status = row.locator(".cc-semantic-index-status");
    await expect(status).toContainText("Estimated remaining: Estimating…");
    await expect(status).toContainText(/[1-9][\d,]* chunks embedded/);
    await expect(status).toContainText("Elapsed:");
    await expect(status).toContainText("Estimated remaining: ~", { timeout: 20_000 });
    await expect(row.locator("button")).toBeDisabled();
    await settings.setViewportSize({ width: 390, height: 844 });
    await row.screenshot({ path: test.info().outputPath("progress-settings.png") });
    await expect(status).toContainText("Index ready", { timeout: 20_000 });
    await expect(row.getByRole("button", { name: "Rebuild", exact: true })).toBeEnabled();

    const index = JSON.parse(await readFile(join(rig.paths.vault, ".obsidian/plugins/claude-companion/semantic-index.json"), "utf8"));
    for (const path of Object.keys(notes)) expect(index.notes[path].chunks.length).toBeGreaterThan(1);
  } finally {
    await closeServer(endpoint.server);
  }
});
