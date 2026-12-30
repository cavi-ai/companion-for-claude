import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";
import { gzipSync, strToU8 } from "fflate";
import { parseHTML } from "linkedom";
import { expect, it } from "vitest";
import { compressedEmbeddedAssets } from "../tools/compress-embedded-assets.mjs";
import { COMPANION_VAULT_CLI_SOURCE } from "../src/cli/vaultCli";
import { PROXY_SOURCE } from "../src/integrations/desktopExtension";
import { renderArgumentMap } from "../src/living/argumentMap";
import { renderChapterMap } from "../src/living/chapterMap";
import { renderDatasetExplorer } from "../src/living/datasetExplorer";

it("embeds the installer scripts and worker without changing their text", async () => {
  const directory = await mkdtemp(join(tmpdir(), "companion-embedded-assets-"));
  try {
    const workerPath = join(directory, "embed-worker.txt.gz");
    const worker = 'self.postMessage("Résumé");\n';
    await writeFile(workerPath, gzipSync(strToU8(worker), { mtime: 0 }));
    const result = await build({
      stdin: {
        contents: `
          export { COMPANION_VAULT_CLI_SOURCE } from "./src/cli/vaultCli.ts";
          export { PROXY_SOURCE } from "./src/integrations/desktopExtension.ts";
          import { inflateEmbeddedText } from "./src/embeddedText.ts";
          import workerData, { byteLength } from ${JSON.stringify(workerPath)};
          export const worker = inflateEmbeddedText(workerData, byteLength);
        `,
        resolveDir: fileURLToPath(new URL("../", import.meta.url)),
      },
      bundle: true,
      write: false,
      platform: "browser",
      format: "cjs",
      target: "es2021",
      plugins: [compressedEmbeddedAssets()],
    });
    const sandbox = { module: { exports: {} }, TextDecoder, Uint8Array };
    const bundle = result.outputFiles[0]!.text;
    expect(bundle).not.toContain("function isLoopbackBridgeUrl(raw)");
    expect(bundle).not.toContain("async function parseMessages(response)");
    expect(bundle).not.toContain("function launchObsidian(vaultName)");
    runInNewContext(bundle, sandbox);
    expect(sandbox.module.exports).toEqual({ COMPANION_VAULT_CLI_SOURCE, PROXY_SOURCE, worker });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it("compresses the living view scripts without changing the generated pages", async () => {
  const result = await build({
    stdin: {
      contents: `
        export { renderChapterMap } from "./src/living/chapterMap.ts";
        export { renderDatasetExplorer } from "./src/living/datasetExplorer.ts";
        export { renderArgumentMap } from "./src/living/argumentMap.ts";
      `,
      resolveDir: fileURLToPath(new URL("../", import.meta.url)),
    },
    bundle: true, write: false, minify: true, platform: "browser", format: "cjs", target: "es2021",
    plugins: [compressedEmbeddedAssets()],
  });
  const code = result.outputFiles[0]!.text;
  type Renderers = {
    renderChapterMap: typeof renderChapterMap;
    renderDatasetExplorer: typeof renderDatasetExplorer;
    renderArgumentMap: typeof renderArgumentMap;
  };
  const sandbox = { module: { exports: {} as Renderers }, TextDecoder, Uint8Array };
  runInNewContext(code, sandbox);
  const { renderChapterMap: chapters, renderDatasetExplorer: dataset } = sandbox.module.exports;
  const map = { summary: "Tides", chapters: [{ start: 0, title: "Intro", summary: "" }], moments: [] };
  const video = { title: "Ocean", transcript: { segments: [{ start: 0, text: "Waves" }], chapters: [] } };
  const table = { columns: ["Price"], rows: [["1 200"]], total: 1 };
  const meta = { title: "Prices", asset: "prices.csv" };
  const pages = [renderChapterMap(map, video), renderDatasetExplorer(table, meta)];
  expect([chapters(map, video), dataset(table, meta)]).toEqual(pages);
  const argument = { thesis: "Tides", claims: [], takeaway: "Waves" };
  const article = { title: "Ocean", text: "Lunar gravity" };
  const argumentPage = renderArgumentMap(argument, article);
  expect(sandbox.module.exports.renderArgumentMap(argument, article)).toBe(argumentPage);
  for (const page of [...pages, argumentPage]) {
    const styles = parseHTML(page).document.querySelector("style")!.textContent!;
    for (const rule of styles.trim().split("\n").filter(Boolean)) expect(code.includes(rule)).toBe(false);
  }
  for (const page of pages) {
    const scripts = parseHTML(page).document.querySelectorAll("script:not([type])");
    expect(scripts).toHaveLength(1);
    const script = scripts[0]!.textContent ?? "";
    expect(script.trim()).not.toBe("");
    expect(code.includes(script)).toBe(false);
  }
});
