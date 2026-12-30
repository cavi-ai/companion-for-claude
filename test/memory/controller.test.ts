import { describe, it, expect, vi } from "vitest";
import { MemoryController, type MemoryControllerDeps } from "../../src/memory/controller";
import { RECORDED_HEADING, splitRecorded } from "../../src/memory/record";
import type { SessionMeta, SessionReader } from "../../src/memory/sessions";
import { emptyDigest } from "../../src/memory/transcript";
import { DEFAULT_SETTINGS } from "../../src/types";

const MEMORY = "Claude/Sessions/What Claude Knows.md";
const digest = "---\nsession_id: s-1\n---\n\n# Session\n\ndid things\n";
const recordedNote = (...lines: string[]) =>
  `---\ntype: claude-memory\n---\n\n# What Claude Knows\n\n## Projects\n\n- Alpha\n\n${RECORDED_HEADING}\n\n${lines.join("\n")}\n`;

function setup(files: Record<string, string>, reply: () => Promise<string>) {
  const store = new Map(Object.entries(files));
  const prompts: string[] = [];
  const notice = vi.fn();
  const deps = {
    settings: () => ({ ...DEFAULT_SETTINGS, memoryEnabled: true, memoryFolder: "Claude/Sessions" }),
    isMobile: false,
    ingestApp: {},
    vaultBasePath: () => null,
    vault: {
      markdownFilesUnder: (prefix: string) => [...store.keys()].filter((p) => p.startsWith(`${prefix}/`)).map((path) => ({ path, mtime: 1 })),
      readContent: async (path: string) => store.get(path) ?? null,
      writeContent: async (path: string, content: string) => { store.set(path, content); },
    },
    router: () => ({
      complete: async (_role: string, opts: Record<string, unknown>) => {
        prompts.push(String(opts.user));
        return { text: await reply(), provider: { label: "test" } };
      },
    }),
    excludedSessionIds: () => [],
    getActiveConversation: () => null,
    sessionHosts: () => [],
    notice,
    refreshMemoryView: async () => {},
    openFile: async () => {},
    openSessionPicker: () => {},
    normalizePath: (p: string) => p,
  } as unknown as MemoryControllerDeps;
  return { controller: new MemoryController(deps), store, prompts, notice };
}

describe("listVaultSessions", () => {
  const reader = (sessions: SessionMeta[]): SessionReader => ({
    list: async () => sessions,
    read: async ({ id }) => ({ ...emptyDigest(), sessionId: id }),
  });
  const withHosts = (sessionHosts: MemoryControllerDeps["sessionHosts"], excluded: string[] = []) => {
    const notice = vi.fn();
    const deps = {
      settings: () => DEFAULT_SETTINGS, isMobile: false, vaultBasePath: () => "/v/vault",
      excludedSessionIds: () => excluded, sessionHosts, notice,
    } as unknown as MemoryControllerDeps;
    return { controller: new MemoryController(deps), notice };
  };

  it("merges the selected hosts newest first and reads each session through its own host", async () => {
    const { controller } = withHosts(() => [
      { label: "Claude Code", open: async () => reader([{ id: "a", mtimeMs: 1, preview: "older" }, { id: "own", mtimeMs: 9, preview: "a Companion chat" }]) },
      { label: "Codex", open: async () => reader([{ id: "b", mtimeMs: 2, preview: "newer" }]) },
    ], ["own"]);
    const sessions = await controller.listVaultSessions();
    expect(sessions.map(({ id, host }) => [id, host])).toEqual([["b", "Codex"], ["a", "Claude Code"]]);
    expect((await sessions[0]!.digest()).sessionId).toBe("b");
  });

  it("names a host it cannot read and still lists the others", async () => {
    const { controller, notice } = withHosts(() => [
      { label: "OpenCode", open: async () => { throw new Error("OpenCode was not found on this computer."); } },
      { label: "Codex", open: async () => reader([{ id: "b", mtimeMs: 2, preview: "newer" }]) },
    ]);
    expect((await controller.listVaultSessions()).map(({ id }) => id)).toEqual(["b"]);
    expect(notice).toHaveBeenCalledWith("Could not read OpenCode sessions: OpenCode was not found on this computer.");
  });

  it("reports a listing limitation and still captures the newest session", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const read: string[] = [];
    const { controller, notice } = withHosts(() => [{
      label: "Codex",
      open: async () => ({
        list: async (_vault, onWarning) => {
          onWarning?.("Compressed sessions are unavailable.");
          return [{ id: "a", mtimeMs: 1, preview: "older" }, { id: "b", mtimeMs: 2, preview: "newer" }];
        },
        read: async ({ id }) => { read.push(id); throw new Error("stop"); },
      }),
    }]);
    await controller.captureLatestSession();
    expect(read).toEqual(["b"]);
    expect(notice).toHaveBeenCalledWith("Compressed sessions are unavailable.", 8000);
  });

  it("says when no agent is selected for import", async () => {
    const { controller, notice } = withHosts(() => []);
    await controller.openSessionPicker();
    expect(notice).toHaveBeenCalledWith(expect.stringContaining("No agent is selected for session import"), 8000);
  });
});

const MERGED = "## Projects\n\n- Alpha uses pnpm (recorded 2026-10-02)\n";

describe("consolidateMemory with recorded facts", () => {
  it("runs on recorded facts alone and clears the section on success", async () => {
    const note = recordedNote("- 2026-10-02 · codex · Uses pnpm");
    const { controller, store, prompts } = setup({ [MEMORY]: note }, async () => MERGED);
    await controller.consolidateMemory({ quiet: true });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("FACTS RECORDED BY AGENTS");
    expect(prompts[0]).toContain("Uses pnpm");
    expect(prompts[0]).not.toContain(RECORDED_HEADING);
    const written = store.get(MEMORY) ?? "";
    expect(written).toContain("Alpha uses pnpm");
    expect(written).not.toContain(RECORDED_HEADING);
  });

  it("leaves the note untouched when the model call fails", async () => {
    const note = recordedNote("- 2026-10-02 · codex · Uses pnpm");
    const { controller, store } = setup({ [MEMORY]: note, "Claude/Sessions/a.md": digest }, async () => { throw new Error("boom"); });
    await controller.consolidateMemory({ quiet: true });
    expect(store.get(MEMORY)).toBe(note);
  });

  it("leaves the note untouched when the reply is unusable", async () => {
    const note = recordedNote("- 2026-10-02 · codex · Uses pnpm");
    const { controller, store } = setup({ [MEMORY]: note }, async () => "");
    await controller.consolidateMemory({ quiet: true });
    expect(store.get(MEMORY)).toBe(note);
  });

  it("keeps a fact recorded while the model was running", async () => {
    const note = recordedNote("- 2026-10-02 · codex · Uses pnpm");
    const late = "- 2026-10-02 · codex · Ships on Fridays";
    const files: Record<string, string> = { [MEMORY]: note };
    const ctx = setup(files, async () => {
      ctx.store.set(MEMORY, `${note}${late}\n`);
      return MERGED;
    });
    await ctx.controller.consolidateMemory({ quiet: true });
    const { recorded } = splitRecorded(ctx.store.get(MEMORY) ?? "");
    expect(recorded).toEqual([late]);
    expect(ctx.store.get(MEMORY)).toContain("Alpha uses pnpm");
  });

  it("does nothing without digests or recorded facts", async () => {
    const { controller, prompts, notice } = setup({ [MEMORY]: "---\ntype: claude-memory\n---\n\n# What Claude Knows\n\n## A\n\n- x\n" }, async () => MERGED);
    await controller.consolidateMemory();
    expect(prompts).toHaveLength(0);
    expect(notice).toHaveBeenCalledWith(expect.stringContaining("No session digests"));
  });
});
