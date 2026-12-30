import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, matchesGlob, resolve } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

interface Job {
  needs?: string | string[];
  "timeout-minutes"?: number;
  strategy?: { matrix: { include: { suite: string; args: string }[] } };
  steps: { id?: string; run?: string; with?: Record<string, unknown> }[];
}

const root = resolve("../.github/workflows");
const run = promisify(execFile);

function jobs(file: string): Record<string, Job> {
  return (parse(readFileSync(join(root, file), "utf8")) as { jobs: Record<string, Job> }).jobs;
}

/** Runs the route job's path step on a commit that changes one file and returns its outputs. */
function routeOutputs(changed: string): string {
  const repo = mkdtempSync(join(tmpdir(), "companion-route-"));
  const env = {
    ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.org",
    GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.org",
  };
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8", env }).trim();
  const output = join(repo, ".git", "route-output");
  try {
    git("init", "--quiet");
    git("commit", "--quiet", "--allow-empty", "-m", "Base");
    const base = git("rev-parse", "HEAD");
    mkdirSync(dirname(join(repo, changed)), { recursive: true });
    writeFileSync(join(repo, changed), "changed\n");
    git("add", "--all");
    git("commit", "--quiet", "-m", "Change");
    writeFileSync(output, "");
    const script = jobs("obsidian-plugin-ci.yml").route?.steps.find((step) => step.id === "paths")?.run ?? "exit 1";
    execFileSync("bash", ["-e", "-c", script], { cwd: repo, env: { ...env, BASE_SHA: base, GITHUB_OUTPUT: output } });
    return readFileSync(output, "utf8");
  } finally { rmSync(repo, { recursive: true, force: true }); }
}

async function listTests(args: string[]): Promise<string[]> {
  const { stdout } = await run(process.execPath, [
    "node_modules/@playwright/test/cli.js", "test", "--config=e2e/playwright.config.ts", "--list", ...args,
  ]);
  return stdout.split("\n").filter((line) => line.includes(" › ")).map((line) => line.trim());
}

// The standalone release repository does not carry these workflow files.
describe.skipIf(!existsSync(join(root, "obsidian-plugin-ci.yml")))("CI workflows", () => {
  it("stops every job within 15 minutes", () => {
    const unbounded = readdirSync(root).filter((file) => /\.ya?ml$/.test(file)).flatMap((file) =>
      Object.entries(jobs(file))
        .filter(([, job]) => !((job["timeout-minutes"] ?? Infinity) <= 15))
        .map(([name, job]) => `${file} ${name}: ${job["timeout-minutes"] ?? "no limit"}`));
    expect(unbounded).toEqual([]);
  });

  it("runs every e2e test in exactly one parallel job", async () => {
    const suites = jobs("obsidian-plugin-ci.yml").e2e?.strategy?.matrix.include ?? [];
    expect(suites.length).toBeGreaterThan(1);
    // One listing at a time: concurrent listings compile the specs into one cache and report unstable line numbers.
    const all = await listTests([]);
    const parts: string[][] = [];
    for (const { args } of suites) parts.push(await listTests(args.split(" ")));
    expect(all.length).toBeGreaterThan(0);
    expect(parts.filter((part) => part.length === 0)).toEqual([]);
    expect(parts.flat().sort()).toEqual(all.sort());
  }, 120_000);

  it("starts for a change to any workflow file and runs the suites", () => {
    const files = readdirSync(root).map((file) => `.github/workflows/${file}`);
    const { on } = parse(readFileSync(join(root, "obsidian-plugin-ci.yml"), "utf8")) as { on: Record<"push" | "pull_request", { paths: string[] }> };
    for (const event of ["push", "pull_request"] as const) {
      expect(files.filter((file) => !on[event].paths.some((pattern) => matchesGlob(file, pattern))), event).toEqual([]);
    }
    expect(files.filter((file) => routeOutputs(file) !== "")).toEqual([]);
    expect(routeOutputs("guides/architecture.md")).toBe("docs-only=true\n");
  }, 30_000);

  it("writes the e2e image cache from one job", () => {
    const writers = Object.entries(jobs("obsidian-plugin-ci.yml"))
      .filter(([, job]) => job.steps.some((step) => step.with?.["cache-to"]))
      .map(([name]) => name);
    expect(writers).toHaveLength(1);
  });

  it("starts verification and e2e independently after routing", () => {
    const { verify, e2e } = jobs("obsidian-plugin-ci.yml");
    expect(verify!.needs).toBe("route");
    expect(e2e!.needs).toBe("route");
  });
});
