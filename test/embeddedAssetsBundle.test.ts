import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";
import { gzipSync, strToU8 } from "fflate";
import { expect, it } from "vitest";
import { compressedEmbeddedAssets } from "../tools/compress-embedded-assets.mjs";
import { COMPANION_VAULT_CLI_SOURCE } from "../src/cli/vaultCli";
import { PROXY_SOURCE } from "../src/integrations/desktopExtension";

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
    runInNewContext(result.outputFiles[0]!.text, sandbox);
    expect(sandbox.module.exports).toEqual({ COMPANION_VAULT_CLI_SOURCE, PROXY_SOURCE, worker });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
