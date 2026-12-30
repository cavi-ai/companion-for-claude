import { expect, it } from "vitest";
import { build } from "esbuild";
import { runInNewContext } from "node:vm";
import { fileURLToPath } from "node:url";
import { compressedSkillRegistry } from "../tools/compress-skill-registry.mjs";
import { SKILLS } from "../src/workflows/skillRegistry.generated";
import * as agent from "../src/agent/prompt";
import * as artifacts from "../src/artifacts/designSystem";
import { SEED_TYPES, seedFiles } from "../src/ontology/seed";

it("keeps every bundled ontology type and rendered schema note identical", async () => {
  const result = await build({
    entryPoints: [fileURLToPath(new URL("../src/ontology/seed.ts", import.meta.url))],
    bundle: true, write: false, minify: true, platform: "browser", format: "cjs", target: "es2021",
    plugins: [compressedSkillRegistry()],
  });
  const sandbox = { module: { exports: {} as typeof import("../src/ontology/seed") }, Uint8Array, TextDecoder };
  runInNewContext(result.outputFiles[0]!.text, sandbox);
  expect(sandbox.module.exports.SEED_TYPES).toEqual(SEED_TYPES);
  expect(sandbox.module.exports.seedFiles()).toEqual(seedFiles());
});

it("keeps the agent and artifact instructions identical after bundling", async () => {
  const result = await build({
    stdin: {
      contents: 'export * from "./src/agent/prompt.ts"; export * from "./src/artifacts/designSystem.ts";',
      resolveDir: fileURLToPath(new URL("../", import.meta.url)),
    },
    bundle: true, write: false, platform: "browser", format: "cjs", target: "es2021",
    plugins: [compressedSkillRegistry()],
  });
  const sandbox = { module: { exports: {} }, Uint8Array, TextDecoder };
  const bundle = result.outputFiles[0]!.text;
  runInNewContext(bundle, sandbox);
  expect(sandbox.module.exports).toEqual({ ...agent, ...artifacts });
  expect(bundle).not.toContain("properties.project");
});

it("preserves every workflow field and prompt in the compressed browser bundle", async () => {
  const result = await build({
    entryPoints: [fileURLToPath(new URL("../src/workflows/skillRegistry.generated.ts", import.meta.url))],
    bundle: true, write: false, platform: "browser", format: "cjs", target: "es2021",
    plugins: [compressedSkillRegistry()],
  });
  const exported: { SKILLS?: unknown } = {};
  const sandbox = {
    module: { exports: exported }, exports: exported, atob, Uint8Array, TextDecoder,
  };
  runInNewContext(result.outputFiles[0]!.text, sandbox);
  expect(JSON.parse(JSON.stringify(sandbox.module.exports.SKILLS))).toEqual(SKILLS);
});
