import { describe, expect, it } from "vitest";
import { strToU8, zipSync } from "fflate";
import { hostInstall, installerHosts } from "../../src/integrations/hosts";
import { fetchAgentRelease, parseInstallPreview } from "../../src/integrations/agentInstaller";
import { DesktopIntegrationCoordinator } from "../../src/integrations/desktopCoordinator";
import { DesktopRuntime, type DesktopFsPort, type ExecFilePort } from "../../src/integrations/desktopRuntime";

const HASH = "a".repeat(64);
const COMMIT = "b".repeat(40);
const RELEASE = { tag: "v9.1.0", commit: COMMIT };
const DATA = `/Users/me/Library/Application Support/Companion for Claude/obsidian-agent/${RELEASE.tag}/${COMMIT}`;
const SCRIPT = `${DATA}/scripts/install.mjs`;
const preview = (host: string): string => [
  `obsidian-agent ${host} user installation preview`,
  `Destination: /Users/me/plugins/obsidian-agent`,
  "COPY .codex-plugin/plugin.json",
  "COPY skills/source-digest/SKILL.md",
  `Preview hash: ${HASH}`,
  `Apply by repeating this command with --confirm ${HASH}`,
].join("\n");

const zip = (files: Record<string, string>): ArrayBuffer =>
  zipSync(Object.fromEntries(Object.entries(files).map(([name, body]) => [name, strToU8(body)]))).slice().buffer;

function github(archive: ArrayBuffer, tag = RELEASE.tag, verified = true) {
  const urls: string[] = [];
  const request = async (url: string) => {
    urls.push(url);
    if (url.endsWith("/releases/latest")) {
      return { status: 200, json: { tag_name: tag }, arrayBuffer: new ArrayBuffer(0) };
    }
    if (url.endsWith(`/commits/tags/${tag}`)) {
      return { status: 200, json: { sha: COMMIT, commit: { verification: { verified } } }, arrayBuffer: new ArrayBuffer(0) };
    }
    return { status: 200, json: null, arrayBuffer: archive };
  };
  return { urls, request };
}

const ROOTS = { codex: "/Users/me/plugins/obsidian-agent", opencode: "/Users/me/.config/opencode", agy: "/Users/me/.gemini/config/plugins/obsidian-agent" };
const SKILL = "skills/source-digest/SKILL.md";
/** What the installer leaves in a host's folder. */
const installFiles = (host: keyof typeof ROOTS, record: Record<string, unknown> = {}): [string, string][] => [
  [`${ROOTS[host]}/${SKILL}`, "skill"],
  [`${ROOTS[host]}/.obsidian-agent-install.json`, JSON.stringify({ identity: "obsidian-agent", host, scope: "user", previewHash: HASH, files: [SKILL], ...record })],
];

function rig(options: { installed: string[]; disk?: Map<string, string>; run?: (args: string[]) => string; beforeDownload?: () => Promise<void> }) {
  const written = new Map<string, string>();
  const runs: { executable: string; args: string[] }[] = [];
  const { urls, request } = github(zip({ "cavi-ai-obsidian-agent-1/scripts/install.mjs": "installer", "cavi-ai-obsidian-agent-1/capabilities.json": "{}" }));
  const fs: DesktopFsPort = {
    read: async (path) => options.disk?.get(path) ?? null,
    backup: async () => null,
    atomicWrite: async (path, body) => { written.set(path, body); },
    writeBinary: async (path, data) => { written.set(path, new TextDecoder().decode(data)); },
  };
  const exec: ExecFilePort = {
    run: async (executable, args) => {
      runs.push({ executable, args });
      return { stdout: options.run?.(args) ?? preview("codex"), stderr: "" };
    },
  };
  const runtime = new DesktopRuntime({
    exec, fs, platform: "darwin", homeDir: "/Users/me",
    locate: async (binary) => (options.installed.includes(binary) ? { executable: `/bin/${binary}`, version: "1.2.3" } : null),
    agentRelease: async () => {
      await options.beforeDownload?.();
      return fetchAgentRelease(request);
    },
  });
  const coordinator = new DesktopIntegrationCoordinator({
    runtime,
    providerReady: () => true,
    vaultPath: "/Vault",
    prepareClaudeDesktopBridge: async () => ({ port: 1, token: "t" }),
    copy: async () => undefined,
  });
  return { coordinator, runtime, runs, urls, written };
}

describe("obsidian-agent install plans", () => {
  it("plans the documented installer command for Codex and none of the Claude Code steps", () => {
    const { plan } = hostInstall("codex", "installer");
    const input = { node: "/bin/node", script: SCRIPT };
    expect(plan(input).map(({ executable, args }) => [executable, ...args])).toEqual([["/bin/node", SCRIPT, "--host", "codex", "--scope", "user"]]);
    expect(plan({ ...input, confirm: HASH })[0]!.args.slice(-2)).toEqual(["--confirm", HASH]);
    expect(JSON.stringify(plan(input))).not.toMatch(/claude|marketplace/);
  });

  it("covers every registered host the installer documents, and says staging Codex does not activate it", () => {
    expect(installerHosts().map((host) => [host.id, host.install.host])).toEqual([["codex", "codex"], ["opencode", "opencode"], ["antigravity", "agy"]]);
    expect(hostInstall("codex", "installer").note).toMatch(/does not activate/);
  });

  it("refuses output without a preview hash", () => {
    expect(parseInstallPreview(preview("codex"))).toEqual({
      destination: "/Users/me/plugins/obsidian-agent",
      files: [".codex-plugin/plugin.json", "skills/source-digest/SKILL.md"],
      hash: HASH,
    });
    expect(() => parseInstallPreview("Destination: /x")).toThrow("did not print a preview");
  });
});

describe("fetchAgentRelease", () => {
  it("downloads the newest published release and drops the archive's root folder", async () => {
    const { urls, request } = github(zip({ "root-1/": "", "root-1/scripts/install.mjs": "x" }));
    const release = await fetchAgentRelease(request);
    expect(release).toMatchObject(RELEASE);
    expect(Object.keys(release.files)).toEqual(["scripts/install.mjs"]);
    expect(urls).toEqual([
      "https://api.github.com/repos/cavi-ai/obsidian-agent/releases/latest",
      "https://api.github.com/repos/cavi-ai/obsidian-agent/commits/tags/v9.1.0",
      `https://api.github.com/repos/cavi-ai/obsidian-agent/zipball/${COMMIT}`,
    ]);
  });

  it("does not download an archive for an unverified commit", async () => {
    const { urls, request } = github(zip({ "root/scripts/install.mjs": "x" }), RELEASE.tag, false);
    await expect(fetchAgentRelease(request)).rejects.toThrow("could not verify");
    expect(urls).toHaveLength(2);
  });

  it("rejects an archive that writes outside its folder, a tag that is a path, and one without the installer", async () => {
    await expect(fetchAgentRelease(github(zip({ "root/scripts/install.mjs": "x", "root/../../evil": "x" })).request)).rejects.toThrow("unsafe path");
    await expect(fetchAgentRelease(github(zip({}), "../v1").request)).rejects.toThrow("no usable release");
    await expect(fetchAgentRelease(github(zip({ "root/README.md": "x" })).request)).rejects.toThrow("no installer");
  });
});

describe("installing obsidian-agent through the coordinator", () => {
  it("reports detected hosts without a download", async () => {
    const { runtime, urls, runs } = rig({ installed: ["node", "codex"] });
    expect(await runtime.inspectAgentInstalls()).toEqual({
      node: true,
      hosts: [{ host: "codex", version: "1.2.3", installed: false }, { host: "opencode", version: null, installed: false }, { host: "agy", version: null, installed: false }],
    });
    expect(urls).toEqual([]);
    expect(runs).toEqual([]);
  });

  it("reads each host's installed state from its folder every time it is inspected", async () => {
    const disk = new Map([...installFiles("codex"), ...installFiles("opencode"), ...installFiles("agy")]);
    const installed = async () => {
      const { coordinator } = rig({ installed: ["node", "codex"], disk });
      await coordinator.refresh();
      return coordinator.snapshot().agentInstalls?.hosts.filter((host) => host.installed).map(({ host }) => host);
    };
    expect(await installed()).toEqual(["codex", "opencode", "agy"]);
    disk.delete(`${ROOTS.agy}/${SKILL}`);
    disk.delete(`${ROOTS.opencode}/.obsidian-agent-install.json`);
    expect(await installed()).toEqual(["codex"]);
  });

  it("reads the installed version from the manifest the record names", async () => {
    const withManifest = (host: keyof typeof ROOTS, manifest: string, body: string) =>
      [...installFiles(host, { files: [SKILL, manifest] }), [`${ROOTS[host]}/${manifest}`, body]] as [string, string][];
    const { runtime } = rig({ installed: [], disk: new Map([
      ...withManifest("codex", ".codex-plugin/plugin.json", JSON.stringify({ name: "obsidian-agent", version: "9.1.0" })),
      ...installFiles("opencode"),
      ...withManifest("agy", "plugin.json", "not json"),
    ]) });
    expect((await runtime.inspectAgentInstalls()).hosts).toEqual([
      { host: "codex", version: null, installed: true, agentVersion: "9.1.0" },
      { host: "opencode", version: null, installed: true },
      { host: "agy", version: null, installed: true },
    ]);
  });

  it.each([
    ["another host's record", { host: "agy" }],
    ["another package's record", { identity: "other" }],
    ["a record without files", { files: [] }],
    ["a record that names a file outside the folder", { files: [SKILL, "../obsidian-agent/" + SKILL] }],
  ])("does not report %s as an install", async (_, record) => {
    const { runtime } = rig({ installed: [], disk: new Map(installFiles("codex", record)) });
    expect((await runtime.inspectAgentInstalls()).hosts[0]).toEqual({ host: "codex", version: null, installed: false });
  });

  it("shows the installer's preview, then applies exactly that hash", async () => {
    const disk = new Map<string, string>();
    const { coordinator, runs, written } = rig({
      installed: ["node", "codex"], disk,
      run: (args) => { if (args.includes("--confirm")) for (const [path, body] of installFiles("codex")) disk.set(path, body); return preview("codex"); },
    });
    const seen: unknown[] = [];
    await coordinator.installAgent("codex", async (step) => {
      seen.push(step);
      expect(runs).toHaveLength(step.phase === "preview" ? 0 : 1);
      return true;
    });
    expect(seen).toEqual([
      { phase: "preview", release: RELEASE },
      { phase: "apply", preview: { host: "codex", release: RELEASE, destination: "/Users/me/plugins/obsidian-agent", files: [".codex-plugin/plugin.json", "skills/source-digest/SKILL.md"], hash: HASH } },
    ]);
    expect(runs[1]).toEqual({ executable: "/bin/node", args: [SCRIPT, "--host", "codex", "--scope", "user", "--confirm", HASH] });
    expect([...written.keys()].every((path) => path.startsWith(`${DATA}/`))).toBe(true);
    const state = coordinator.snapshot();
    expect(state.agentInstalls?.hosts[0]).toEqual({ host: "codex", version: "1.2.3", installed: true });
    expect(state.message).toMatch(/staged for Codex .*does not activate/);
  });

  it("applies nothing when the preview is declined", async () => {
    const { coordinator, runs } = rig({ installed: ["node", "codex"] });
    await coordinator.installAgent("codex", async (step) => step.phase === "preview");
    expect(runs).toHaveLength(1);
  });

  it("writes and executes nothing when preview execution is declined", async () => {
    const { coordinator, runs, written } = rig({ installed: ["node", "codex"] });
    await coordinator.installAgent("codex", async () => false);
    expect(runs).toEqual([]);
    expect(written.size).toBe(0);
  });

  it("never launches the installer when the modal closes during download", async () => {
    let startDownload!: () => void;
    let finishDownload!: () => void;
    const started = new Promise<void>((resolve) => { startDownload = resolve; });
    const download = new Promise<void>((resolve) => { finishDownload = resolve; });
    const { coordinator, runs, written } = rig({
      installed: ["node", "codex"],
      beforeDownload: () => {
        startDownload();
        return download;
      },
    });
    const installation = coordinator.installAgent("codex", async () => true);
    await started;
    coordinator.dispose();
    finishDownload();
    await installation;
    expect(runs).toEqual([]);
    expect(written.size).toBe(0);
  });

  it("downloads nothing without Node.js, and keeps an installer failure retryable", async () => {
    const missing = rig({ installed: ["codex"] });
    await missing.coordinator.installAgent("codex", async () => true);
    expect(missing.coordinator.snapshot().error).toEqual({ message: expect.stringContaining("Node.js was not found") as string, recovery: "retry-install-codex" });
    expect(missing.urls).toEqual([]);

    const refused = rig({ installed: ["node", "opencode"], run: (args) => { if (args.includes("--confirm")) throw new Error("refusing to overwrite unowned destination: /x"); return preview("opencode"); } });
    await refused.coordinator.installAgent("opencode", async () => true);
    expect(refused.coordinator.snapshot().error?.message).toContain("refusing to overwrite unowned destination");
    await refused.coordinator.refresh();
    expect(refused.coordinator.snapshot().agentInstalls?.hosts.some((host) => host.installed)).toBe(false);
  });
});
