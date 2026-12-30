import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { expect, it } from "vitest";
import { parse } from "yaml";
import { sourceInput } from "./releaseLayout";

async function releaseSteps(): Promise<{ name: string; if?: string; run?: string }[]> {
  const workflow = parse(await readFile(sourceInput(".github/workflows/release-obsidian-plugin.yml"), "utf8"));
  return workflow.jobs.release.steps;
}

it("pins lightweight and annotated release tags to the checkout even when the remote changes", async () => {
  const root = await mkdtemp(join(tmpdir(), "companion-tags-"));
  const origin = join(root, "source");
  const checkout = join(root, "checkout");
  const script = resolve("tools/verify-release-tag.mjs");
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.org",
    GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.org",
  };
  const git = (...args: string[]) => execFileSync("git", args, {
    cwd: origin, encoding: "utf8", env, input: "", stdio: "pipe",
  }).trim();
  const verify = (...args: string[]) => spawnSync(process.execPath, [script, ...args], {
    cwd: checkout, encoding: "utf8",
  });
  try {
    await mkdir(origin);
    git("init", "--quiet");
    const tree = git("mktree");
    const head = git("commit-tree", tree, "-m", "Initial release");
    git("update-ref", "HEAD", head);
    git("update-ref", "refs/tags/obsidian-v1.2.3", head);
    git("tag", "--no-sign", "-a", "obsidian-v1.2.4", "-m", "Annotated release");
    git("clone", "--quiet", origin, checkout);
    for (const version of ["1.2.3", "1.2.4"]) {
      expect(verify(version)).toMatchObject({ status: 0, stdout: "verified\n" });
    }
    expect(verify("1.2.5").stderr).toContain("Missing release tag");
    expect(verify("1.2.5", "--allow-new")).toMatchObject({ status: 0, stdout: "missing\n" });
    expect(verify("1.2.*", "--allow-new").status).toBe(1);
    const other = git("commit-tree", tree, "-p", head, "-m", "Other release");
    git("update-ref", "refs/tags/obsidian-v1.2.3", other);
    git("tag", "--no-sign", "-fa", "obsidian-v1.2.4", other, "-m", "Moved tag");
    for (const version of ["1.2.3", "1.2.4"]) {
      const result = verify(version, "--allow-new");
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`points to ${other}, but this checkout is ${head}`);
    }
    await rm(origin, { recursive: true, force: true });
    expect(verify("1.2.5", "--allow-new").status).toBe(1);
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("checks the remote tag before mirroring and again immediately before artifact publication", async () => {
  const steps = await releaseSteps();
  const runs = steps.map(step => step.run ?? "");
  for (const input of runs.filter(run => run.includes("verify-release-tag.mjs"))) {
    const syntax = spawnSync("bash", ["-n"], { input, encoding: "utf8" });
    expect(syntax.status, syntax.stderr).toBe(0);
  }
  const state = steps.find(step => step.name === "Resolve release state")!.run!;
  expect(state).toContain('verifyVersion.mjs "$TRIGGER"');
  expect(state).toContain('verify-release-tag.mjs "$TRIGGER"');
  expect(steps.find(step => step.name === "Mirror source into the release repo")!.if).toBe("steps.state.outputs.mirror_state == 'new'");
  expect(steps.find(step => step.name === "Tag the release repo")!.if).toBe("steps.state.outputs.mirror_state == 'new'");
  const wait = steps.find(step => step.name === "Wait for the release repo to publish")!;
  expect(wait.if).toBe("steps.state.outputs.mirror_state != 'published'");
  expect(wait.run).toContain('gh api "repos/cavi-ai/companion-for-claude/releases/tags/$VERSION"');
  const pin = runs.findIndex(run => run.includes('git push origin "HEAD:refs/tags/obsidian-v$VERSION"'));
  expect(pin).toBeGreaterThan(runs.indexOf(state));
  expect(runs[pin]).toContain('verify-release-tag.mjs "$VERSION"');
  expect(pin).toBeLessThan(steps.findIndex(step => step.name === "Mirror source into the release repo"));
  const publish = runs.find(run => run.includes("gh release upload"))!;
  const check = publish.indexOf('verify-release-tag.mjs "$VERSION"');
  expect(check).toBeGreaterThan(publish.indexOf("cavi-release.mjs envelope"));
  expect(check).toBeLessThan(publish.indexOf("gh release upload"));
  expect(publish).toContain("--verify-tag");
});

it.each([
  { name: "starts a new release", sourceTag: "missing", mirrorTag: false, http: "404 Not Found", expected: "new" },
  { name: "waits for a tagged mirror release that is still unpublished", sourceTag: "verified", mirrorTag: true, http: "404 Not Found", expected: "pending" },
  { name: "reuses a published mirror release", sourceTag: "verified", mirrorTag: true, http: "200 OK", expected: "published" },
  { name: "rejects a pending mirror tag without its source tag", sourceTag: "missing", mirrorTag: true, http: "404 Not Found", error: "requires its original obsidian-v1.2.3 tag" },
  { name: "rejects a published mirror release without its source tag", sourceTag: "missing", mirrorTag: true, http: "200 OK", error: "requires its original obsidian-v1.2.3 tag" },
  { name: "rejects a failed mirror lookup", sourceTag: "verified", mirrorTag: true, http: "403 Forbidden", error: "Cannot check publication" },
])("$name", async ({ sourceTag, mirrorTag, http, expected, error }) => {
  const run = (await releaseSteps()).find(step => step.name === "Resolve release state")!.run!;
  const root = await mkdtemp(join(tmpdir(), "companion-release-state-"));
  const output = join(root, "output");
  try {
    await writeFile(output, "");
    const result = spawnSync("bash", [], {
      input: `node() {
        case "$1" in
          */verifyVersion.mjs) return 0 ;;
          */verify-release-tag.mjs) printf '%s\\n' "$SOURCE_TAG" ;;
          *) return 1 ;;
        esac
      }
      gh() {
        case "$*" in
          'api --include repos/cavi-ai/companion-for-claude/releases/tags/1.2.3')
            printf 'HTTP/2.0 %s\\n' "$HTTP_STATUS"
            test "$HTTP_STATUS" = '200 OK' ;;
          'api repos/cavi-ai/companion-for-claude/git/matching-refs/tags/1.2.3')
            printf '%s\\n' "$MIRROR_REFS" ;;
          *) return 1 ;;
        esac
      }
${run}`,
      env: {
        ...process.env, GITHUB_EVENT_NAME: "workflow_dispatch", INPUT_VERSION: "1.2.3", GITHUB_OUTPUT: output,
        SOURCE_TAG: sourceTag, HTTP_STATUS: http,
        MIRROR_REFS: JSON.stringify([{ ref: mirrorTag ? "refs/tags/1.2.3" : "refs/tags/1.2.30" }]),
      },
      encoding: "utf8",
    });
    expect(result.status, result.stderr).toBe(error ? 1 : 0);
    if (error) expect(result.stdout).toContain(error);
    const outputs = await readFile(output, "utf8");
    expect(outputs).toBe(error ? "" : `version=1.2.3\nmirror_state=${expected}\ntag_state=${sourceTag}\n`);
  } finally { await rm(root, { recursive: true, force: true }); }
});

it.each([
  { draft: "true", upload: "0", status: 0, calls: "verify\nupload\nverify\npublish\n" },
  { draft: "false", upload: "0", status: 0, calls: "verify\nupload\n" },
  { draft: "true", upload: "1", status: 1, calls: "verify\nupload\n" },
])("handles CAVI artifact upload with draft=$draft and upload status=$upload", async ({ draft, upload, status, calls }) => {
  const run = (await releaseSteps()).find(step => step.name === "Publish the CAVI release artifact")!.run!;
  const publication = run.slice(run.indexOf('node obsidian-plugin/tools/verify-release-tag.mjs "$VERSION"'));
  const result = spawnSync("bash", [], {
    input: `set -euo pipefail
      node() { printf 'verify\\n'; }
      gh() {
        case "$*" in
          'release view obsidian-v1.2.3 --json isDraft --jq .isDraft') printf '%s\\n' "$DRAFT_STATE" ;;
          'release upload obsidian-v1.2.3 artifact.tar.gz artifact.tar.gz.sha256 --clobber')
            printf 'upload\\n'
            return "$UPLOAD_STATUS" ;;
          'release edit obsidian-v1.2.3 --draft=false --verify-tag') printf 'publish\\n' ;;
          *) return 1 ;;
        esac
      }
${publication}`,
    env: {
      ...process.env, DRAFT_STATE: draft, UPLOAD_STATUS: upload, TAG: "obsidian-v1.2.3", VERSION: "1.2.3",
      ARTIFACT: "artifact.tar.gz", GITHUB_OUTPUT: "/dev/null", RUNNER_TEMP: tmpdir(),
    },
    encoding: "utf8",
  });
  expect(result.status, result.stderr).toBe(status);
  expect(result.stdout).toBe(calls);
});

it("exports the complete release package, including locked workspace configuration", async () => {
  const root = await mkdtemp(join(tmpdir(), "companion-package-"));
  const source = join(root, "source"); const output = join(root, "output");
  const files = ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "tsconfig.json", "vitest.config.ts", "esbuild.config.mjs", "eslint.config.mjs", "main.js", "manifest.json", "styles.css", "versions.json"];
  try {
    await mkdir(source);
    for (const file of files) await writeFile(join(source, file), `fixture for ${file}\n`);
    const result = spawnSync(process.execPath, ["tools/prepare-release-package.mjs", source, output], { encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    for (const file of files) expect(await readFile(join(output, file), "utf8")).toBe(`fixture for ${file}\n`);
  } finally { await rm(root, { recursive: true, force: true }); }
});

it.each([
  { name: "Plugin CI passed on the release checkout", own: true, tested: "release", verified: true },
  { name: "an unrelated workflow has a passing check with the same name", otherWorkflow: true, verified: false },
  { name: "the PR verify job tested the release tree with base changes included", pr: true, tested: "release", verified: true },
  { name: "the PR head matches but verify tested a different merge tree", pr: true, tested: "different", verified: false },
  { name: "the PR verify job has no checkout evidence", pr: true, verified: false },
  { name: "the PR verify job failed on the release tree", pr: true, tested: "release", conclusion: "failure", verified: false },
  { name: "the checkout marker was skipped", pr: true, tested: "release", markerConclusion: "skipped", verified: false },
  { name: "there is no CI run or merged pull request", verified: false },
  { name: "the lookup fails", lookup: "fail", verified: false },
])("reports verified=$verified when $name", async ({ own, otherWorkflow, pr, tested, conclusion = "success", markerConclusion = "success", lookup, verified }) => {
  const run = (await releaseSteps()).find(step => step.name === "Find the CI result for this commit")!.run!;
  const root = await mkdtemp(join(tmpdir(), "companion-release-ci-"));
  const output = join(root, "output");
  try {
    const workspace = resolve();
    const git = (...args: string[]) => execFileSync("git", args, { cwd: workspace, encoding: "utf8" }).trim();
    const commit = git("rev-parse", "HEAD");
    const tree = git("rev-parse", "HEAD^{tree}");
    const head = "a".repeat(40);
    const testedTree = tested === "release" ? tree : "b".repeat(40);
    await writeFile(output, "");
    const result = spawnSync("bash", ["-e"], {
      input: `gh() {
        test "$LOOKUP" != fail || return 1
        case "$*" in
          *"/commits/$GITHUB_SHA/check-runs"*) printf '%s\\n' "$UNRELATED_CHECKS" ;;
          *"/actions/workflows/obsidian-plugin-ci.yml/runs?head_sha=$GITHUB_SHA&"*) printf '%s' "$DIRECT_RUN" ;;
          *"/actions/workflows/obsidian-plugin-ci.yml/runs?event=pull_request&head_sha=$PR_HEAD&"*) printf '%s' "$PR_RUN" ;;
          *"/commits/$GITHUB_SHA/pulls?"*) printf '%s\\n' "$PRS" ;;
          *"/actions/runs/42/attempts/2/jobs?"*) printf '%s\\n' "$JOBS" ;;
          *) return 1 ;;
        esac
      }
      export -f gh
${run}`,
      env: {
        ...process.env, GITHUB_REPOSITORY: "o/r", GITHUB_SHA: commit, GITHUB_OUTPUT: output,
        LOOKUP: lookup ?? "", PR_HEAD: head, UNRELATED_CHECKS: otherWorkflow ? "1" : "0",
        DIRECT_RUN: own ? "42\t2\n" : "", PR_RUN: pr ? "42\t2\n" : "",
        PRS: JSON.stringify(pr ? [{ merged_at: "2026-01-01T00:00:00Z", merge_commit_sha: commit, head: { sha: head } }] : []),
        JOBS: JSON.stringify({ jobs: [{ name: "typecheck · lint · test · build", conclusion,
          steps: tested ? [{ name: `Verified tree ${testedTree}`, conclusion: markerConclusion }] : [],
        }] }),
      },
      encoding: "utf8",
    });
    expect(result.status, result.stderr).toBe(0);
    expect(await readFile(output, "utf8")).toBe(verified ? "verified=true\n" : "");
  } finally { await rm(root, { recursive: true, force: true }); }
});

it.each([
  { verified: "true", calls: "install --frozen-lockfile\nrun build\n" },
  { verified: "", calls: "install --frozen-lockfile\nrun typecheck\nrun lint\ntest\nrun build\n" },
])("runs typecheck, lint and tests on release only without a CI result (verified=$verified)", async ({ verified, calls }) => {
  const run = (await releaseSteps()).find(step => step.name === "Install, verify, build")!.run!;
  const root = await mkdtemp(join(tmpdir(), "companion-release-gate-"));
  try {
    const result = spawnSync("bash", ["-e"], {
      input: `pnpm() { printf '%s\\n' "$*"; test "$*" != 'run build' || : > main.js; }\n${run}`,
      cwd: root, env: { ...process.env, VERIFIED: verified }, encoding: "utf8",
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe(calls);
  } finally { await rm(root, { recursive: true, force: true }); }
});
