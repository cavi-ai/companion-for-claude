import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { mcpPost } from "../test/fakes/mcpClient";
import { expect, test } from "./fixtures";

async function freePort(): Promise<number> {
  const server = createServer();
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => address && typeof address !== "string" ? resolve(address.port) : reject(new Error("No port")));
    });
  });
}

type Host = {
  workspace: {
    openLinkText(path: string, source: string, newLeaf: boolean): Promise<void>;
    getLeaf(kind: string): { openFile(file: unknown, state?: unknown): Promise<void> };
    getActiveFile(): unknown;
  };
  commands: { executeCommandById(id: string): Promise<void> };
  plugins: { plugins: Record<string, { syncMcpServer(): Promise<void>; resolvedMcpToken(): string }> };
  vault: { adapter: { read(path: string): Promise<string> } };
};

test("research bridge registers ten questions, preserves titles and completes a reviewed outline", async ({ rig }, testInfo) => {
  const port = await freePort();
  const harness = await rig.reset({
    settingsOverride: { mcpEnabled: true, mcpPort: port, mcpAllowWrites: true, mcpToken: randomUUID() },
    extraFiles: { "Inbox/Estuary.md": "Salinity rose.", "Inbox/Anecdote.md": "Possible seasonal effect." },
  });
  const { page } = harness;
  try {
    const bearer = await page.evaluate(async () => {
      const app = (window as unknown as { app: Host }).app;
      await app.commands.executeCommandById("claude-companion:seed-ontology");
      const plugin = app.plugins.plugins["claude-companion"]!;
      await plugin.syncMcpServer();
      return plugin.resolvedMcpToken();
    });
    const read = (path: string) => page.evaluate((p) => (window as unknown as { app: Host }).app.vault.adapter.read(p), path);
    let id = 0;
    const rpc = async (method: string, params: Record<string, unknown>) => {
      const res = await fetch(`http://127.0.0.1:${port}/mcp`, mcpPost(bearer, ++id, method, params));
      const reply = await res.json();
      expect(reply.error).toBeUndefined();
      return reply.result;
    };
    const call = async (name: string, args: object) => {
      const result = await rpc("tools/call", { name, arguments: args });
      const text = result.content[0].text as string;
      expect(result.isError, text).toBeFalsy();
      return text;
    };
    await expect.poll(async () => JSON.parse(await call("ontology_get", { type: "research-question" })).types[0]?.name).toBe("research-question");
    const project = JSON.parse(await call("research_project_create", {
      title: "Estuary: seasonal change", question: "What explains salinity changes?", folder: "Research/Estuary",
    })).path as string;
    const snapshot = async () => JSON.parse(await call("research_project_read", { project }));
    const invalid = await rpc("tools/call", {
      name: "note_create",
      arguments: {
        title: "Q1 Seasonal effects", type: "research-question", content: "Compare matched tides.",
        properties: { question: "How does salinity change at station 1?", project: [`[[${project}]]`], status: "open" },
      },
    });
    expect(invalid.isError).toBe(true);
    expect(invalid.content[0].text).toContain("one quoted wikilink");
    expect((await snapshot()).counts).toMatchObject({ questions: 0, issues: 0 });
    for (let i = 1; i <= 10; i++) {
      const title = `Q${i} Seasonal effects`;
      const question = `How does salinity change at station ${i}?`;
      await call("note_create", {
        title, type: "research-question", folder: "Research/Estuary/Questions",
        properties: { question, project: `[[${project}]]`, status: "open" },
        content: `# ${title}\n\n## Question\n\n${question}\n\n## Comparison\n\nCompare both tides at station ${i}.`,
      });
      if (i === 1) {
        expect((await snapshot()).counts).toMatchObject({ questions: 1, issues: 0 });
        const note = await read(`Research/Estuary/Questions/${title}.md`);
        expect(note).toContain(`project: "[[${project}]]"`);
        expect(note.match(/^# .+$/gm)).toEqual([`# ${title}`]);
        expect(note).toContain("Compare both tides at station 1.");
        const retry = await rpc("tools/call", {
          name: "note_create",
          arguments: { title, type: "research-question", content: "Revised", properties: { question, project: `[[${project}]]`, status: "open" } },
        });
        expect(retry.isError).toBe(true);
        expect(retry.content[0].text).toContain("already exists");
        expect(await read(`Research/Estuary/Questions/${title}.md`)).toBe(note);
      }
    }
    for (const name of ["Estuary", "Anecdote"]) {
      const asset = `Inbox/${name}.md`;
      await call("research_source_import", { project, title: name, source_kind: "vault", asset, captured_text: await call("note_read", { path: asset }) });
    }
    const captured_text = "Mean salinity rose at high tide.";
    const args = { project, source_kind: "web", title: "Observations: tide effects", url: "https://example.org/tides", captured_text };
    const source = JSON.parse(await call("research_source_import", args)).path as string;
    expect(source).not.toContain(":");
    expect(await read(source)).toContain('title: "Observations: tide effects"');
    expect(JSON.parse(await call("research_source_import", args))).toMatchObject({ kind: "duplicate", path: source });
    await call("research_source_import", { ...args, title: "Survey: rivers", url: "https://example.org/rivers", captured_text: "Annual river discharge." });
    expect((await snapshot()).counts).toMatchObject({ questions: 10, sources: 4, issues: 0 });
    const evidence = JSON.parse(await call("research_evidence_capture", { project, source, title: "Observation: high tide", excerpt: captured_text })).path;
    await call("research_evidence_locate", { evidence, locator_kind: "paragraph", locator_value: "1" });
    await call("research_evidence_review", { evidence, review_state: "reviewed" });
    const claim = JSON.parse(await call("research_claim_create", { project, title: "Tidal effect", proposition: captured_text })).path;
    await call("research_claim_link", { project, claim, evidence, relation: "supports" });
    await call("research_claim_review", { claim, review_state: "reviewed" });
    expect(JSON.parse(await call("research_audit", { project }))).toEqual([]);
    const outline = JSON.parse(await call("research_outline_generate", { project, claims: [claim] }));
    expect(await read(outline.path)).toContain("Tidal effect");
    expect((await snapshot()).counts).toMatchObject({ questions: 10, sources: 4, evidence: 1, claims: 1, documents: 1, issues: 0 });
    await page.evaluate(() => (window as unknown as { app: Host }).app.workspace.openLinkText("Research/Estuary/Questions/Q1 Seasonal effects.md", "", false));
    const view = page.locator('.workspace-leaf.mod-active [data-type="markdown"]');
    await expect(view.getByText("Compare both tides at station 1.", { exact: true }).first()).toBeVisible();
    await view.screenshot({ path: testInfo.outputPath("research-question.png"), animations: "disabled" });
    await expect(view.locator(".inline-title:visible, .HyperMD-header-1:visible, h1:visible").filter({ hasText: "Q1 Seasonal effects" })).toHaveCount(1);
    const filename = view.locator(".inline-title").first();
    await filename.focus();
    await expect(filename).toBeVisible();
    await filename.blur();
    await page.evaluate(async () => {
      const { workspace } = (window as unknown as { app: Host }).app;
      const file = workspace.getActiveFile();
      await workspace.getLeaf("tab").openFile(file, { state: { mode: "preview" } });
    });
    await expect(view.locator(".markdown-preview-view h1")).toHaveText("Q1 Seasonal effects");
    await expect(view.locator(".inline-title:visible, h1:visible").filter({ hasText: "Q1 Seasonal effects" })).toHaveCount(1);
    await view.screenshot({ path: testInfo.outputPath("research-question-reading.png"), animations: "disabled" });
    const title = "Q11: How does salinity change after rain?";
    await call("note_create", {
      type: "research-question", title, content: "Compare matched tides.",
      properties: { project: `[[${project}]]`, status: "open", question: title },
    });
    await page.evaluate(() => (window as unknown as { app: Host }).app.workspace.openLinkText(
      "Research/Estuary/Questions/Q11 How does salinity change after rain.md", "", false,
    ));
    await expect(view.locator(".markdown-preview-view").getByText("Compare matched tides.", { exact: true })).toBeVisible();
    const headings = view.locator(".inline-title:visible, .HyperMD-header-1:visible, h1:visible").filter({ hasText: "salinity change after rain" });
    await expect(headings).toHaveCount(1);
    await expect(headings).toContainText(title);
    await view.screenshot({ path: testInfo.outputPath("question-punctuation.png"), animations: "disabled" });
  } finally {
    await harness.close();
  }
});
