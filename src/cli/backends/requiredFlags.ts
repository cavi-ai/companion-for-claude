// Checks a CLI's own help output for the flags Companion passes to it.

import type { CliBackend, CliProbeRun } from "./types";

const ANSI_STYLE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");

function stripAnsi(text: string): string {
  return text.replace(ANSI_STYLE, "");
}

/** Go CLIs list long flags with one dash and accept either form. */
function listsFlag(help: string, flag: string): boolean {
  const pattern = flag.startsWith("--") ? `--?${flag.slice(2)}` : flag;
  return new RegExp(`(?<![\\w-])${pattern}(?![\\w-])`).test(help);
}

/** A message naming the required flags the help output lacks. Null when none are missing, or when the help command fails or lists no options. */
export async function missingFlagProblem(backend: CliBackend, run: CliProbeRun, version: string): Promise<string | null> {
  if (!backend.helpArgv || !backend.requiredFlags) return null;
  const { stdout, stderr = "", code } = await run([...backend.helpArgv]);
  const help = stripAnsi(`${stdout}\n${stderr}`);
  if (code !== 0 || !/^\s*-{1,2}[A-Za-z]/m.test(help)) return null;
  const missing = backend.requiredFlags.filter((flag) => !listsFlag(help, flag));
  if (missing.length === 0) return null;
  const name = version ? `${backend.label} ${version}` : backend.label;
  return `${name} does not support ${missing.join(", ")}, which Companion needs to run it. Install a version that does.`;
}
