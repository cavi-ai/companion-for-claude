import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

let root = "";
const children: ReturnType<typeof spawn>[] = [];

function startProcess(): number {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  children.push(child);
  return child.pid!;
}

async function stopProcess(pid: number): Promise<void> {
  const child = children.find((candidate) => candidate.pid === pid)!;
  const exited = once(child, "exit");
  child.kill("SIGKILL");
  await exited;
}

const recordRig = (obsidianPid: number) => writeFile(join(root, "state.json"), JSON.stringify({ pid: process.pid, obsidianPid }));

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "companion-rig-process-"));
  vi.stubEnv("CC_E2E_ROOT", root);
  vi.resetModules();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const child of children.splice(0)) child.kill("SIGKILL");
  await rm(root, { recursive: true, force: true });
});

it("accepts a rig whose Obsidian process is the one the run connected to", async () => {
  const { assertSameObsidian } = await import("../../e2e/rig/client");
  const connected = startProcess();
  await recordRig(connected);
  await expect(assertSameObsidian(connected)).resolves.toBeUndefined();
});

it("rejects a rig that restarted Obsidian during the run", async () => {
  const { assertSameObsidian } = await import("../../e2e/rig/client");
  const connected = startProcess();
  const restarted = startProcess();
  await recordRig(restarted);
  await expect(assertSameObsidian(connected)).rejects.toThrow(`connected to ${connected}, now ${restarted}`);
});

it("fails Playwright teardown if Obsidian changed before a worker connected", async () => {
  const { default: globalSetup } = await import("../../e2e/globalSetup");
  const original = startProcess();
  await recordRig(original);
  const teardown = await globalSetup();

  await stopProcess(original);
  const replacement = startProcess();
  await recordRig(replacement);

  await expect(Promise.resolve().then(() => teardown())).rejects.toThrow(`connected to ${original}, now ${replacement}`);
});

it("rejects a rig whose Obsidian exited or whose state is gone", async () => {
  const { assertSameObsidian } = await import("../../e2e/rig/client");
  const connected = startProcess();
  await expect(assertSameObsidian(connected)).rejects.toThrow("now none");
  await recordRig(connected);
  await stopProcess(connected);
  await expect(assertSameObsidian(connected)).rejects.toThrow("now none");
});
