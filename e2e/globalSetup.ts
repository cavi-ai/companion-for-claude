import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { PLUGIN_ROOT, assertSameObsidian, liveState, startRig } from "./rig/client.ts";

export default async function globalSetup(): Promise<() => Promise<void>> {
  const live = await liveState();
  const state = live ?? await startRig();
  if (live && process.env.CC_E2E_RELOAD === "1") {
    const cli = fileURLToPath(new URL("./rig/cli.ts", import.meta.url));
    execFileSync(process.execPath, [cli, "reload"], { cwd: PLUGIN_ROOT, stdio: "inherit" });
  }

  await assertSameObsidian(state.obsidianPid);
  return () => assertSameObsidian(state.obsidianPid);
}
