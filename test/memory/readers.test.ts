import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { nodeRolloutFiles, rolloutFilesWith } from "../../src/memory/nodeReader";
import { codexSessionReader } from "../../src/memory/readers/codex";
import { opencodeRunner, opencodeSessionReader } from "../../src/memory/readers/opencode";
import type { CliRuntime } from "../../src/cli/runtime";
import { renderDigestNote } from "../../src/memory/note";

const fixture = (name: string): string => readFileSync(join(__dirname, "../fixtures/memory", name), "utf8");
const ROLLOUT = fixture("codex-rollout.jsonl");
const THREAD = "0199aaaa-1111-7222-8333-444455556666";

async function codexHome(files: Record<string, string | Uint8Array>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "cc-codex-sessions-"));
  for (const [name, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, name)), { recursive: true });
    await writeFile(join(root, name), text, "utf8");
  }
  return root;
}
const day = (id: string): string => `2026/12/01/rollout-2026-12-01T10-00-00-${id}.jsonl`;

describe("Codex session reader", () => {
  it("digests a recorded session into the user prompts and the files touched", async () => {
    const reader = codexSessionReader(nodeRolloutFiles, await codexHome({ [day(THREAD)]: ROLLOUT }));
    const [session] = await reader.list("/v/vault");
    const digest = await reader.read(session!);
    expect(digest.prose).toEqual([
      { role: "user", text: "Rename the index note" },
      { role: "assistant", text: "Renamed it to Home." },
    ]);
    expect(digest.filesTouched).toEqual(["/v/vault/Notes/Index.md", "/v/vault/Notes/Home.md", "/v/vault/Notes/Log.md"]);
    expect(digest.toolActions).toContainEqual({ tool: "shell", target: "ls Notes" });
    expect(digest.toolActions).toContainEqual({ tool: "mcp__obsidian-vault__vault_search", target: "index" });
    expect(digest).toMatchObject({
      sessionId: THREAD, assistant: "Codex", model: "model-a", gitBranch: "main", cwd: "/v/vault",
      startedAt: "2026-12-01T10:00:00.000Z", endedAt: "2026-12-01T10:00:09.000Z", inputTokens: 100, outputTokens: 30,
    });
  });

  it("lists only the top-level sessions recorded in the vault folder", async () => {
    const sub = ROLLOUT.replace('"source":"cli"', `"source":"cli","parent_thread_id":"${THREAD}"`).replaceAll(`"id":"${THREAD}"`, '"id":"child"');
    const root = await codexHome({
      [day(THREAD)]: ROLLOUT,
      [day("other")]: ROLLOUT.replaceAll("/v/vault", "/v/other"),
      [day("child")]: sub,
      "2026/12/01/notes.txt": "ignored",
    });
    const sessions = await codexSessionReader(nodeRolloutFiles, root).list("/v/vault");
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({ id: THREAD, preview: "Rename the index note", startedAt: "2026-12-01T10:00:00.000Z" });
  });

  it("lists and digests a compressed session", async () => {
    const root = await codexHome({ [`${day(THREAD)}.zst`]: zstdCompressSync(ROLLOUT) });
    const reader = codexSessionReader(nodeRolloutFiles, root);
    const sessions = await reader.list("/v/vault");
    expect(sessions).toEqual([expect.objectContaining({ id: THREAD, preview: "Rename the index note", path: join(root, `${day(THREAD)}.zst`) })]);
    expect((await reader.read(sessions[0]!)).filesTouched).toContain("/v/vault/Notes/Home.md");
    expect(await reader.list("/v/other")).toEqual([]);
  });

  it("reads the plain file when a compressed copy sits beside it", async () => {
    const root = await codexHome({ [day(THREAD)]: ROLLOUT, [`${day(THREAD)}.zst`]: zstdCompressSync(ROLLOUT) });
    expect((await codexSessionReader(nodeRolloutFiles, root).list("/v/vault")).map(({ path }) => path)).toEqual([join(root, day(THREAD))]);
  });

  it("reports the zstd limitation once while listing readable vault sessions", async () => {
    const compressed = `${day(THREAD)}.zst`;
    const root = await codexHome({
      [compressed]: zstdCompressSync(ROLLOUT),
      [`${day("packed")}.zst`]: zstdCompressSync(ROLLOUT.replaceAll(THREAD, "packed")),
      [day("plain")]: ROLLOUT.replaceAll(THREAD, "plain"),
    });
    const files = rolloutFilesWith({});
    const warnings: string[] = [];
    const sessions = await codexSessionReader(files, root).list("/v/vault", (warning) => { warnings.push(warning); });
    expect(sessions.map(({ id }) => id)).toEqual(["plain"]);
    expect(warnings).toEqual(["This Obsidian version cannot read compressed Codex sessions (zstd)."]);
    await expect(files.read(join(root, compressed))).rejects.toThrow("zstd");
  });

  it("keeps the readable vault session and skips unscoped rollouts without zstd", async () => {
    const newer = day(THREAD).replace("10-00-00", "11-00-00");
    const root = await codexHome({
      [day(THREAD)]: ROLLOUT,
      [`${newer}.zst`]: zstdCompressSync(ROLLOUT),
      [`${day("elsewhere")}.zst`]: zstdCompressSync(ROLLOUT.replaceAll(THREAD, "elsewhere").replaceAll("/v/vault", "/v/other")),
      [`${day("child")}.zst`]: zstdCompressSync(ROLLOUT.replaceAll(THREAD, "child").replace('"source":"cli"', `"source":"cli","parent_thread_id":"${THREAD}"`)),
    });
    const reader = codexSessionReader(rolloutFilesWith({}), root);

    expect((await reader.list("/v/vault")).map(({ path }) => path)).toEqual([join(root, day(THREAD))]);
    expect(await reader.list("/v/empty")).toEqual([]);
  });

  it("lists nothing when Codex has recorded no session", async () => {
    expect(await codexSessionReader(nodeRolloutFiles, join(tmpdir(), "cc-no-codex-sessions")).list("/v/vault")).toEqual([]);
  });

  it("keeps readable sessions when a rollout disappears during the scan", async () => {
    const missing = day("removed");
    const root = await codexHome({ [day(THREAD)]: ROLLOUT, [missing]: ROLLOUT });
    const files = {
      ...nodeRolloutFiles,
      list: async (path: string) => {
        const paths = await nodeRolloutFiles.list(path);
        await unlink(join(path, missing));
        return paths;
      },
    };
    await expect(codexSessionReader(files, root).list("/v/vault")).resolves.toEqual([
      expect.objectContaining({ id: THREAD, path: join(root, day(THREAD)) }),
    ]);
  });
});

describe("OpenCode session reader", () => {
  const listed = [
    { id: "ses_1", title: "Merge the meeting notes", updated: 1764583209000, created: 1764583200000, projectId: "prj_1", directory: "/v/vault" },
    { id: "ses_2", title: "Elsewhere", updated: 1764583209000, created: 1764583200000, projectId: "prj_1", directory: "/v/vault/sub" },
    { id: "ses_3", title: "Companion utility request", updated: 1764583209000, created: 1764583200000, projectId: "prj_1", directory: "/v/vault" },
  ];
  const run = async (argv: string[]): Promise<string> => {
    if (argv[1] === "list") return JSON.stringify(listed);
    if (argv.join(" ") === "session export ses_1 --standalone") return fixture("opencode-export.json");
    throw new Error(`unexpected command: ${argv.join(" ")}`);
  };

  it("lists the vault's own sessions without Companion's utility requests", async () => {
    expect(await opencodeSessionReader(run).list("/v/vault")).toEqual([
      { id: "ses_1", mtimeMs: 1764583209000, cwd: "/v/vault", startedAt: "2025-12-01T10:00:00.000Z", preview: "Merge the meeting notes" },
    ]);
  });

  it("lists every session when the project holds more than OpenCode's default page", async () => {
    const many = Array.from({ length: 150 }, (_, i) => ({ ...listed[0], id: `ses_${i}` }));
    const paged = async (argv: string[]): Promise<string> => {
      expect(argv).toEqual(expect.arrayContaining(["session", "list", "--format", "json", "--standalone"]));
      const at = argv.indexOf("--max-count");
      return JSON.stringify(many.slice(0, at < 0 ? 100 : Number(argv[at + 1])));
    };
    expect(await opencodeSessionReader(paged).list("/v/vault")).toHaveLength(150);
  });

  it("digests an exported session into the user prompts and the files touched", async () => {
    const reader = opencodeSessionReader(run);
    const [session] = await reader.list("/v/vault");
    const digest = await reader.read(session!);
    expect(digest.prose).toEqual([
      { role: "user", text: "Merge the meeting notes" },
      { role: "assistant", text: "Merged both notes into All." },
    ]);
    expect(digest.filesTouched).toEqual(["Meetings/A.md", "Meetings/B.md", "Meetings/All.md"]);
    expect(digest).toMatchObject({ sessionId: "ses_1", assistant: "OpenCode", model: "provider/model-b", cwd: "/v/vault", inputTokens: 120, outputTokens: 40 });
  });

  it("names OpenCode, not Claude, in the captured note", async () => {
    const note = renderDigestNote(await opencodeSessionReader(run).read({ id: "ses_1", mtimeMs: 0, preview: "" }), { baseTags: [] });
    expect(note).toContain("**OpenCode:**");
    expect(note).toContain("## What OpenCode did");
    expect(note).not.toContain("Claude");
  });

  it("runs the installed OpenCode in the vault folder and keeps characters split across chunks", async () => {
    const child = (code: number, out: Uint8Array[], err: string) => ({
      stdin: { write: () => true, end: () => {} },
      stdout: { on: (_: string, emit: (chunk: unknown) => void) => queueMicrotask(() => out.forEach(emit)) },
      stderr: { on: (_: string, emit: (chunk: unknown) => void) => queueMicrotask(() => emit(err)) },
      on: (event: string, emit: (value: unknown) => void) => { if (event === "close") setTimeout(() => emit(code), 0); },
      kill: () => true,
    });
    const spawned: unknown[] = [];
    let next = child(0, [], "");
    const runtime = {
      find: async () => ({ executable: "/bin/opencode", version: "2.7.0" }),
      spawn: (...args: unknown[]) => { spawned.push(args); return next; },
    } as unknown as CliRuntime;
    const bytes = new TextEncoder().encode("café");
    next = child(0, [bytes.slice(0, 4), bytes.slice(4)], "");
    expect(await opencodeRunner(runtime, "/v/vault")(["session", "list"])).toBe("café");
    expect(spawned).toEqual([["/bin/opencode", ["session", "list"], "/v/vault"]]);
    next = child(1, [], "Session not found\n");
    await expect(opencodeRunner(runtime, "/v/vault")(["session", "export", "x"])).rejects.toThrow("Session not found");
  });

  it("reports output that is not a session list", async () => {
    await expect(opencodeSessionReader(async () => "Error").list("/v/vault")).rejects.toThrow("OpenCode returned no session list");
  });
});
