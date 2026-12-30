import {
  DesktopIntegrationError,
  MARKETPLACE_NAME,
  OBSIDIAN_AGENT_PLUGIN_ID,
  claudeDesktopConfigPath,
  claudeExecutableCandidates,
  parseClaudeVersion,
  parseMarketplaceList,
  parsePluginList,
  sanitizeDesktopError,
  vaultPluginInstall,
  type BridgeSetupState,
  type ClaudeCodeInspection,
  type ClaudeCodeTarget,
  type DesktopPlatform,
  type ProbeResult,
} from "./desktop";
import { INSTALL_RECORD, NODE_MISSING, isManifest, manifestVersion, parseInstallPreview, recordedFiles, releaseFilePath, type AgentHostInspection, type AgentInstallInspection, type AgentInstallPreview, type AgentRelease, type AgentReleaseRevision, type InstallerHost } from "./agentInstaller";
import { hostInstall, installerHost, installerHosts, type InstallerInstall } from "./hosts";
import type { ManagedProcessPort } from "../build/desktopExecutor";
import { createNodeCliRuntime, type CliRuntime } from "../cli/runtime";
import {
  EXTENSION_FILE_NAME,
  EXTENSION_VERSION,
  PROXY_SOURCE,
  buildExtensionBundle,
  connectionFileBody,
  connectionFilePath,
  connectionOwnedBy,
  connectorScriptPath,
  refreshedConnectionBody,
  vaultConnectionFilePath,
  type ConnectionVault,
} from "./desktopExtension";
import {
  CLI_HOSTS,
  CLI_HOST_LABELS,
  cliHostCandidates,
  cliHostConfigBody,
  cliHostConfigPath,
  cliHostConfigured,
  jsonServerRunsConnector,
  parseCliVersion,
  type CliHost,
  type CliHostInspection,
  type VaultConnector,
} from "./cliHosts";
import { COMPANION_VAULT_CLI_SOURCE, vaultCliScriptPath } from "../cli/vaultCli";
import {
  GLOBAL_SKILL_HOSTS,
  buildCompanionVaultSkillMd,
  globalSkillPath,
  type GlobalSkillHostId,
} from "./skillTemplate";

export interface ExecResult {
  stdout: string;
  stderr: string;
}

/** Carries the spawn error code so a probe can tell "no such file" from "ran and failed". */
export class ExecFailure extends Error {
  constructor(message: string, readonly code?: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ExecFailure";
  }
}

/** Only these mean the candidate path does not exist. Anything else ran. */
const NOT_INSTALLED_CODES = new Set(["ENOENT", "ENOTDIR", "EACCES", "EPERM"]);

export function isMissingExecutable(cause: unknown): boolean {
  return cause instanceof ExecFailure && !!cause.code && NOT_INSTALLED_CODES.has(cause.code);
}

export interface ExecFileOptions {
  timeoutMs: number;
  maxBytes: number;
  cwd?: string;
}

export interface ExecFilePort {
  run(executable: string, args: string[], options: ExecFileOptions): Promise<ExecResult>;
}

export interface DesktopFsPort {
  read(path: string): Promise<string | null>;
  backup(path: string): Promise<string | null>;
  atomicWrite(path: string, body: string, mode?: number): Promise<void>;
  /** Write bytes, replacing any file at the path. */
  writeBinary(path: string, data: Uint8Array): Promise<void>;
}

export interface VaultSkillHostState {
  id: GlobalSkillHostId;
  label: string;
  path: string;
  installed: boolean;
}

export interface VaultSkillInspection {
  cliPath: string;
  cliInstalled: boolean;
  hosts: VaultSkillHostState[];
}

export interface VaultSkillInstallResult {
  cliPath: string;
  installedPaths: string[];
}

/** What the caller knows about Companion's bridge before Claude Code has been asked. */
export interface BridgeSetupInput {
  enabled: boolean;
  port: number;
  token: string;
}

const DISABLED_BRIDGE: BridgeSetupInput = { enabled: false, port: 0, token: "" };

export interface DesktopRuntimeOptions {
  exec: ExecFilePort;
  fs: DesktopFsPort;
  platform: DesktopPlatform;
  homeDir: string;
  env?: Record<string, string | undefined>;
  /** Directory holding the app executable; the CLI binary ships beside it. */
  execDir?: string | undefined;
  /** Companion's MCP bridge as configured; omitted means disabled. */
  bridge?: BridgeSetupInput | undefined;
  /** The open vault: every agent install and registration is written into it, never user-wide. */
  vault?: ConnectionVault | undefined;
  /** Folder the Claude Desktop extension bundle is written to before it is opened. */
  tempDir?: string | undefined;
  /** Open a file with the app the OS registers for it. */
  openPath?: ((path: string) => Promise<void>) | undefined;
  /** Finds a command and its version on the PATH the CLI chat backends use. */
  locate?: CliRuntime["locate"];
  /** Downloads the newest obsidian-agent release. */
  agentRelease?: (() => Promise<AgentRelease>) | undefined;
}

interface ProcessStreamLike {
  on(event: "data", listener: (chunk: unknown) => void): unknown;
  off(event: "data", listener: (chunk: unknown) => void): unknown;
}

interface ManagedChildLike {
  stdout?: ProcessStreamLike | null;
  stderr?: ProcessStreamLike | null;
  once(event: "error" | "close", listener: (...args: unknown[]) => void): unknown;
  off(event: "error" | "close", listener: (...args: unknown[]) => void): unknown;
  kill(signal?: string): boolean;
}

export type SpawnPort = (executable: string, args: string[], options: { cwd: string; windowsHide: boolean; stdio: ["ignore", "pipe", "pipe"] }) => ManagedChildLike;

export interface ProcessTimerPort {
  setTimeout(callback: () => void, delayMs: number): ReturnType<typeof setTimeout>;
  clearTimeout(handle: ReturnType<typeof setTimeout>): void;
}

export function managedProcessPortFromSpawn(spawn: SpawnPort, timers: ProcessTimerPort): ManagedProcessPort {
  return {
    run(executable, args, options) {
      return new Promise((resolve, reject) => {
        if (options.signal.aborted) {
          reject(new DOMException("aborted", "AbortError"));
          return;
        }
        let child: ManagedChildLike;
        try {
          child = spawn(executable, args, { cwd: options.cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
        } catch (cause) {
          reject(cause instanceof Error ? cause : new Error(String(cause)));
          return;
        }
        let stderr = "";
        let settled = false;
        let abortRequested = false;
        let killTimer: ReturnType<typeof setTimeout> | null = null;
        const onStdout = (chunk: unknown): void => options.onStdout(String(chunk));
        const onStderr = (chunk: unknown): void => { const text = String(chunk); stderr = `${stderr}${text}`.slice(-8_000); options.onStderr(text); };
        const cleanup = (): void => {
          if (killTimer !== null) {
            timers.clearTimeout(killTimer);
            killTimer = null;
          }
          child.stdout?.off("data", onStdout);
          child.stderr?.off("data", onStderr);
          child.off("error", onError);
          child.off("close", onClose);
          options.signal.removeEventListener("abort", onAbort);
        };
        const finish = (fn: () => void): void => {
          if (settled) return;
          settled = true;
          cleanup();
          fn();
        };
        const abortError = (): DOMException => new DOMException("aborted", "AbortError");
        const onError = (cause: unknown): void => finish(() => reject(abortRequested ? abortError() : cause instanceof Error ? cause : new Error(String(cause))));
        const onClose = (code: unknown): void => finish(() => {
          if (abortRequested) reject(abortError());
          else resolve({ code: typeof code === "number" ? code : 1, stderr });
        });
        const onAbort = (): void => {
          if (abortRequested || settled) return;
          abortRequested = true;
          try {
            if (!child.kill("SIGTERM")) {
              finish(() => reject(abortError()));
              return;
            }
            killTimer = timers.setTimeout(() => {
              killTimer = null;
              try {
                if (!child.kill("SIGKILL")) finish(() => reject(abortError()));
              } catch {
                finish(() => reject(abortError()));
              }
            }, 2_000);
          } catch {
            finish(() => reject(abortError()));
          }
        };
        child.stdout?.on("data", onStdout);
        child.stderr?.on("data", onStderr);
        child.once("error", onError);
        child.once("close", onClose);
        options.signal.addEventListener("abort", onAbort, { once: true });
      });
    },
  };
}

export interface ClaudeDesktopInstallInput {
  port: number;
  token: string;
  /** The vault the extension connects to; the connection file names it so the extension can open it. */
  vault?: ConnectionVault;
  configPath?: string;
}

/** This vault's running bridge, as the connection file records it. */
export interface BridgeConnectionInput {
  port: number;
  token: string;
  vault: ConnectionVault;
}

export interface ClaudeDesktopInstallResult {
  /** The extension bundle handed to Claude Desktop. */
  bundlePath: string;
  /** The user-only file the extension reads the bridge URL and token from. */
  connectionPath: string;
  configPath: string;
}

export interface TerminalLaunchResult {
  opened: boolean;
  instruction?: string;
}

const COMMAND_OPTIONS: ExecFileOptions = { timeoutMs: 5_000, maxBytes: 256_000 };

const commandError = (stage: string, cause: unknown, secrets: string[] = []): DesktopIntegrationError => {
  const raw = cause instanceof Error ? cause.message : String(cause);
  return new DesktopIntegrationError(stage, `${stage}: ${sanitizeDesktopError(raw, secrets) || "command failed"}`);
};

const parseLooseVersion = (stdout: string): ProbeResult => {
  const version = stdout.trim().split(/\s+/, 1)[0];
  if (!version) throw new Error("no version reported");
  return { available: true, state: "available", version };
};

export { claudeDesktopConfigPath } from "./desktop";

export class DesktopRuntime {
  private claudeExecutable = "claude";

  constructor(private readonly options: DesktopRuntimeOptions) {}

  /**
   * A candidate that ran and failed outranks one that was never there: reporting
   * "not found" for an installed binary sends the user after the wrong fix. The
   * first such failure is kept, so a later absent candidate cannot overwrite it.
   */
  private async probe(
    executables: string[],
    args: string[],
    parser: (stdout: string) => ProbeResult,
  ): Promise<{ result: ProbeResult; executable?: string }> {
    let ran: { message: string; executable: string } | null = null;
    for (const executable of [...new Set(executables)]) {
      try {
        const command = await this.options.exec.run(executable, args, COMMAND_OPTIONS);
        return { result: parser(command.stdout), executable };
      } catch (cause) {
        if (isMissingExecutable(cause)) continue;
        ran ??= {
          message: sanitizeDesktopError(cause instanceof Error ? cause.message : String(cause)),
          executable,
        };
      }
    }
    if (ran) return { result: { available: false, state: "unreachable", message: ran.message, executable: ran.executable } };
    return { result: { available: false, state: "missing", message: "Command not found." } };
  }

  private claudeCandidates(): string[] {
    return claudeExecutableCandidates(this.options.platform, this.options.homeDir);
  }

  /**
   * PATH inside Obsidian is not the user's shell PATH, so every documented
   * registration target is tried by absolute path too: macOS symlinks
   * /usr/local/bin/obsidian, Linux copies ~/.local/bin/obsidian, and the CLI
   * binary itself ships beside the app executable.
   */
  private obsidianCandidates(): string[] {
    const bundled = this.options.execDir ? [`${this.options.execDir}/obsidian-cli`] : [];
    if (this.options.platform === "win32") return ["obsidian", ...bundled];
    return [
      "obsidian",
      "/usr/local/bin/obsidian",
      `${this.options.homeDir}/.local/bin/obsidian`,
      "/opt/homebrew/bin/obsidian",
      "/usr/bin/obsidian",
      ...bundled,
    ];
  }

  private separator(): string {
    return this.options.platform === "win32" ? "\\" : "/";
  }

  /** The connector a vault's registrations run: the shared script and that vault's own connection file. */
  private connectorFor(vault: ConnectionVault): VaultConnector {
    const env = this.options.env ?? {};
    return {
      scriptPath: connectorScriptPath(this.options.platform, this.options.homeDir, env),
      connectionPath: vaultConnectionFilePath(this.options.platform, this.options.homeDir, env, vault),
    };
  }

  /** Write this vault's connection file and the connector script it is read by. */
  private async writeConnector(connector: VaultConnector, input: BridgeConnectionInput): Promise<void> {
    await this.options.fs.atomicWrite(connector.connectionPath, connectionFileBody(`http://127.0.0.1:${input.port}/mcp`, input.token, input.vault));
    await this.options.fs.atomicWrite(connector.scriptPath, PROXY_SOURCE);
  }

  private claudeCodeTarget(): ClaudeCodeTarget | undefined {
    const vault = this.options.vault;
    return vault?.path ? { vaultPath: vault.path, ...this.connectorFor(vault) } : undefined;
  }

  async inspectClaudeCode(): Promise<ClaudeCodeInspection> {
    const bridgeInput = this.options.bridge ?? DISABLED_BRIDGE;
    const [claudeProbe, obsidianProbe] = await Promise.all([
      this.probe(this.claudeCandidates(), ["--version"], parseClaudeVersion),
      this.probe(this.obsidianCandidates(), ["version"], parseLooseVersion),
    ]);
    const claude = claudeProbe.result;
    const obsidian = obsidianProbe.result;
    this.claudeExecutable = claudeProbe.executable ?? "claude";
    const bridge: BridgeSetupState = { enabled: bridgeInput.enabled, registered: false };
    if (!claude.available) return { claude, obsidian, marketplaceInstalled: false, pluginInstalled: false, pluginEnabled: false, bridge };

    const target = this.claudeCodeTarget();
    // Run in the vault so Claude Code reports the marketplaces and plugins this vault's project settings declare.
    const inVault: ExecFileOptions = target ? { ...COMMAND_OPTIONS, cwd: target.vaultPath } : COMMAND_OPTIONS;
    try {
      const marketplaces = await this.options.exec.run(this.claudeExecutable, ["plugin", "marketplace", "list", "--json"], inVault);
      const plugins = await this.options.exec.run(this.claudeExecutable, ["plugin", "list", "--json"], inVault);
      const marketplaceIds = parseMarketplaceList(marketplaces.stdout);
      const pluginStates = parsePluginList(plugins.stdout);
      // Match the marketplace NAME only: `plugin install <id>@<name>` resolves by
      // name, so a matching repo under a stale name (or a local directory
      // marketplace) would skip `marketplace add` and leave the install with no
      // marketplace to resolve against — the failure this replaced.
      const obsidianAgent = target ? vaultPluginInstall(pluginStates, OBSIDIAN_AGENT_PLUGIN_ID, target.vaultPath) : undefined;
      if (bridgeInput.enabled && target) {
        const projectConfig = await this.options.fs.read(`${target.vaultPath.replace(/[\\/]+$/, "")}${this.separator()}.mcp.json`);
        bridge.registered = jsonServerRunsConnector(projectConfig, target);
      }
      return {
        claude,
        obsidian,
        marketplaceInstalled: marketplaceIds.some((id) => id === MARKETPLACE_NAME),
        pluginInstalled: !!obsidianAgent,
        pluginEnabled: obsidianAgent?.enabled ?? false,
        bridge,
      };
    } catch (cause) {
      throw commandError("Check Claude Code integration", cause);
    }
  }

  async resolveClaudeCodeExecutable(): Promise<string> {
    const inspection = await this.inspectClaudeCode();
    if (!inspection.claude.available) throw new DesktopIntegrationError("Start build", "Claude Code was not found. Open Desktop integrations to install it.");
    return this.claudeExecutable;
  }

  async setupClaudeCode(): Promise<ClaudeCodeInspection> {
    const before = await this.inspectClaudeCode();
    const target = this.claudeCodeTarget();
    const plan = hostInstall("claude-code", "marketplace").plan(before, this.options.platform, target);
    const bridge = this.options.bridge ?? DISABLED_BRIDGE;
    const vault = this.options.vault;
    if (target && vault && plan.some((command) => command.args[0] === "mcp")) {
      await this.writeConnector(target, { port: bridge.port, token: bridge.token, vault });
    }
    for (const command of plan) {
      try {
        const executable = command.executable === "claude" ? this.claudeExecutable : command.executable;
        await this.options.exec.run(executable, command.args, { ...COMMAND_OPTIONS, timeoutMs: 30_000, ...(command.cwd ? { cwd: command.cwd } : {}) });
      } catch (cause) {
        throw commandError(command.stage, cause, [bridge.token]);
      }
    }
    const after = await this.inspectClaudeCode();
    if (!after.pluginInstalled || !after.pluginEnabled) {
      throw new DesktopIntegrationError("Verify obsidian-agent", "Claude Code did not report obsidian-agent as installed and enabled.");
    }
    return after;
  }

  async inspectAgentInstalls(): Promise<AgentInstallInspection> {
    const find = async (binary: string) => (await this.options.locate?.(binary)) ?? null;
    const [node, hosts] = await Promise.all([
      find("node"),
      Promise.all(installerHosts().map(async ({ chat, install }) => {
        const [found, agent] = await Promise.all([find(chat.binary), this.inspectAgentFolder(install)]);
        return { host: install.host, version: found?.version ?? null, ...agent };
      })),
    ]);
    return { node: node !== null, hosts };
  }

  /** Installed means the host's folder holds the installer's record and every file it names. */
  private async inspectAgentFolder({ host, folder }: InstallerInstall): Promise<Pick<AgentHostInspection, "installed" | "agentVersion">> {
    const read = (path: string) => this.options.fs.read([this.options.homeDir.replace(/[\\/]+$/, ""), ...folder, ...path.split("/")].join(this.separator()));
    try {
      const record = await read(INSTALL_RECORD);
      const files = record === null ? [] : recordedFiles(host, record);
      const bodies = await Promise.all(files.map(read));
      if (files.length === 0 || bodies.includes(null)) return { installed: false };
      const manifest = bodies[files.findIndex(isManifest)];
      const agentVersion = manifest ? manifestVersion(manifest) : undefined;
      return { installed: true, ...(agentVersion ? { agentVersion } : {}) };
    } catch (e) {
      console.debug("Claude Companion: obsidian-agent install record read failed", e);
      return { installed: false };
    }
  }

  async previewAgentInstall(host: InstallerHost, approve: (release: AgentReleaseRevision) => Promise<boolean>, signal: AbortSignal): Promise<AgentInstallPreview | null> {
    signal.throwIfAborted();
    const node = await this.installerNode();
    signal.throwIfAborted();
    if (!this.options.agentRelease) throw new DesktopIntegrationError("Download obsidian-agent", "This device cannot download obsidian-agent.");
    const { files, ...release } = await this.options.agentRelease();
    signal.throwIfAborted();
    if (!(await approve(release))) return null;
    for (const [path, data] of Object.entries(files)) {
      signal.throwIfAborted();
      await this.options.fs.writeBinary(this.releasePath(release, path), data);
    }
    signal.throwIfAborted();
    return { host, release, ...parseInstallPreview(await this.runInstaller(host, node, release)) };
  }

  /** Runs the previewed release's installer with the hash the user confirmed; it writes only if the plan still matches. */
  async applyAgentInstall(preview: AgentInstallPreview, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    const node = await this.installerNode();
    signal.throwIfAborted();
    await this.runInstaller(preview.host, node, preview.release, preview.hash);
  }

  private releasePath(release: AgentReleaseRevision, path?: string): string {
    return releaseFilePath(this.options.platform, this.options.homeDir, this.options.env ?? {}, release, path);
  }

  private async installerNode(): Promise<string> {
    const node = await this.options.locate?.("node");
    if (!node) throw new DesktopIntegrationError("Install obsidian-agent", NODE_MISSING);
    return node.executable;
  }

  private async runInstaller(host: InstallerHost, node: string, release: AgentReleaseRevision, confirm?: string): Promise<string> {
    let stdout = "";
    for (const command of installerHost(host).install.plan({ node, script: this.releasePath(release), ...(confirm ? { confirm } : {}) })) {
      try {
        ({ stdout } = await this.options.exec.run(command.executable, command.args, { ...COMMAND_OPTIONS, timeoutMs: 30_000 }));
      } catch (cause) {
        throw commandError(command.stage, cause);
      }
    }
    return stdout;
  }

  /**
   * Hand Claude Desktop the vault extension: write the connection file the
   * extension reads (bridge URL and token, user-only), write the bundle, and open it
   * so Claude Desktop shows its install dialog. Claude Desktop's config is not touched.
   */
  async installClaudeDesktop(input: ClaudeDesktopInstallInput): Promise<ClaudeDesktopInstallResult> {
    const stage = "Install the Claude Desktop extension";
    if (!input.token.trim()) throw new DesktopIntegrationError(stage, "The MCP bridge token is empty.");
    const env = this.options.env ?? {};
    const configPath = input.configPath ?? claudeDesktopConfigPath(this.options.platform, this.options.homeDir, env);
    const { tempDir, openPath } = this.options;
    if (!tempDir || !openPath) throw new DesktopIntegrationError(stage, "This device cannot write or open the extension file.");
    const connectionPath = connectionFilePath(this.options.platform, this.options.homeDir, env);
    await this.options.fs.atomicWrite(connectionPath, connectionFileBody(`http://127.0.0.1:${input.port}/mcp`, input.token, input.vault));
    const separator = this.options.platform === "win32" ? "\\" : "/";
    const bundlePath = `${tempDir.replace(/[\\/]+$/, "")}${separator}${EXTENSION_FILE_NAME}`;
    await this.options.fs.writeBinary(bundlePath, buildExtensionBundle(EXTENSION_VERSION));
    try {
      await openPath(bundlePath);
    } catch (cause) {
      throw commandError(stage, new Error(`${cause instanceof Error ? cause.message : String(cause)}. Open ${bundlePath} with Claude Desktop.`));
    }
    return { bundlePath, connectionPath, configPath };
  }

  /**
   * Keep the connectors on this vault's running bridge: when the connection
   * file names this vault, write the current address and token if they changed,
   * and replace a connector script that differs from this build's. True when
   * anything was written.
   */
  async refreshConnection(input: BridgeConnectionInput): Promise<boolean> {
    if (!input.token.trim()) return false;
    const env = this.options.env ?? {};
    const url = `http://127.0.0.1:${input.port}/mcp`;
    let owned = false;
    let wrote = false;
    // Claude Desktop's shared file, and the file this vault's agent CLI registrations read.
    for (const connectionPath of [connectionFilePath(this.options.platform, this.options.homeDir, env), this.connectorFor(input.vault).connectionPath]) {
      const source = await this.options.fs.read(connectionPath);
      if (!connectionOwnedBy(source, input.vault)) continue;
      owned = true;
      const body = refreshedConnectionBody(source, url, input.token, input.vault);
      if (body !== null) await this.options.fs.atomicWrite(connectionPath, body);
      wrote ||= body !== null;
    }
    if (!owned) return false;
    const scriptPath = connectorScriptPath(this.options.platform, this.options.homeDir, env);
    const script = await this.options.fs.read(scriptPath);
    const staleScript = script !== null && script !== PROXY_SOURCE;
    if (staleScript) await this.options.fs.atomicWrite(scriptPath, PROXY_SOURCE);
    return wrote || staleScript;
  }

  /** Whether this vault's config file for the CLI runs this vault's connector as obsidian-vault. */
  private async cliHostConfiguredIn(host: CliHost, vault: ConnectionVault): Promise<boolean> {
    const source = await this.options.fs.read(cliHostConfigPath(host, vault.path, this.options.platform));
    return cliHostConfigured(host, source, this.connectorFor(vault));
  }

  /** Each agent CLI Companion can connect: whether it is installed and whether this vault's config registers obsidian-vault. */
  async inspectCliHosts(): Promise<CliHostInspection[]> {
    const vault = this.options.vault;
    return Promise.all(CLI_HOSTS.map(async (host) => {
      const { result } = await this.probe(cliHostCandidates(host, this.options.platform, this.options.homeDir), ["--version"], parseCliVersion);
      if (!result.available) return { host, probe: result, registered: false };
      return { host, probe: result, registered: vault?.path ? await this.cliHostConfiguredIn(host, vault).catch(() => false) : false };
    }));
  }

  /**
   * Connect an agent CLI to this vault only: write this vault's connection file
   * and the connector script, then set obsidian-vault in the vault's own config
   * file for the CLI (`.codex/config.toml`, `.agents/mcp_config.json`). The
   * CLI's user config is never written.
   */
  async connectCliHost(host: CliHost, input: BridgeConnectionInput): Promise<CliHostInspection> {
    const label = CLI_HOST_LABELS[host];
    const stage = `Connect ${label}`;
    if (!input.token.trim()) throw new DesktopIntegrationError(stage, "The MCP bridge token is empty.");
    if (!input.vault.path) throw new DesktopIntegrationError(stage, "This vault has no folder on disk to connect.");
    const before = (await this.inspectCliHosts()).find((entry) => entry.host === host);
    if (!before?.probe.available) throw new DesktopIntegrationError(stage, `${label} was not found. Install its command-line tool, then check again.`);
    const connector = this.connectorFor(input.vault);
    const configPath = cliHostConfigPath(host, input.vault.path, this.options.platform);
    const body = cliHostConfigBody(host, await this.options.fs.read(configPath), connector, configPath);
    await this.writeConnector(connector, input);
    await this.options.fs.atomicWrite(configPath, body);
    if (!(await this.cliHostConfiguredIn(host, input.vault))) throw new DesktopIntegrationError(stage, `${configPath} does not hold obsidian-vault after it was written.`);
    return { host, probe: before.probe, registered: true };
  }

  /** Inspect whether `companion-vault.mjs` and the global SKILL.md files are installed. */
  async inspectVaultSkill(): Promise<VaultSkillInspection> {
    const env = this.options.env ?? {};
    const cliPath = vaultCliScriptPath(this.options.platform, this.options.homeDir, env);
    const cliInstalled = (await this.options.fs.read(cliPath)) !== null;
    const hosts = await Promise.all(
      GLOBAL_SKILL_HOSTS.map(async (host) => {
        const target = globalSkillPath(host.id, this.options.platform, this.options.homeDir);
        const installed = (await this.options.fs.read(target)) !== null;
        return { id: host.id, label: host.label, path: target, installed };
      }),
    );
    return { cliPath, cliInstalled, hosts };
  }

  /**
   * Install the zero-dependency `companion-vault.mjs` CLI and global SKILL.md
   * files, backing up skills with different contents before replacing them.
   */
  async installVaultSkill(hostIds?: readonly GlobalSkillHostId[]): Promise<VaultSkillInstallResult> {
    const env = this.options.env ?? {};
    const cliPath = vaultCliScriptPath(this.options.platform, this.options.homeDir, env);
    await this.options.fs.atomicWrite(cliPath, COMPANION_VAULT_CLI_SOURCE, 0o755);
    const targets = hostIds?.length ? hostIds : GLOBAL_SKILL_HOSTS.map((h) => h.id);
    const skillMd = buildCompanionVaultSkillMd(cliPath);
    const installedPaths: string[] = [];
    for (const id of targets) {
      const target = globalSkillPath(id, this.options.platform, this.options.homeDir);
      const existing = await this.options.fs.read(target);
      if (existing !== skillMd) {
        if (existing !== null) await this.options.fs.backup(target);
        await this.options.fs.atomicWrite(target, skillMd, 0o644);
      }
      installedPaths.push(target);
    }
    return { cliPath, installedPaths };
  }

  async openTerminalAtVault(vaultPath: string): Promise<TerminalLaunchResult> {
    const cwdOptions = { ...COMMAND_OPTIONS, cwd: vaultPath };
    const attempts: Array<{ executable: string; args: string[] }> = this.options.platform === "darwin"
      ? [{ executable: "/usr/bin/open", args: ["-a", "Terminal", vaultPath] }]
      : this.options.platform === "win32"
        ? [{ executable: "wt.exe", args: ["-d", vaultPath] }]
        : this.options.platform === "linux"
          ? [
              { executable: "x-terminal-emulator", args: ["--working-directory", vaultPath] },
              { executable: "gnome-terminal", args: [`--working-directory=${vaultPath}`] },
            ]
          : [];
    for (const attempt of attempts) {
      try {
        await this.options.exec.run(attempt.executable, attempt.args, cwdOptions);
        return { opened: true };
      } catch {
        // Try the next fixed launcher; the final fallback is copy-only.
      }
    }
    return { opened: false, instruction: `cd ${quoteForDisplay(vaultPath)} && claude` };
  }
}

function quoteForDisplay(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

export async function createNodeDesktopRuntime(
  platform: DesktopPlatform,
  homeDir: string,
  env: Record<string, string | undefined>,
  bridge?: BridgeSetupInput,
  vault?: ConnectionVault,
  agentRelease?: () => Promise<AgentRelease>,
): Promise<DesktopRuntime> {
  // Obsidian's renderer exposes Node through Electron's require boundary.
  // Leaving dynamic `import("node:…")` in the CJS bundle delegates it to
  // Chromium, which cannot fetch Node builtins and prevents the modal opening.
  const nodeRequire = (window as { require: (module: string) => unknown }).require;
  const { execFile } = nodeRequire("node:child_process") as typeof import("node:child_process");
  const fs = nodeRequire("node:fs/promises") as typeof import("node:fs/promises");
  const path = nodeRequire("node:path") as typeof import("node:path");
  const nodeProcess = nodeRequire("node:process") as typeof import("node:process");
  // Obsidian ships obsidian-cli beside its own executable, so the CLI is reachable
  // even when the registered shim is absent or PATH here is not the shell's.
  const execDir = nodeProcess.execPath ? path.dirname(nodeProcess.execPath) : undefined;

  const errorCode = (cause: unknown): string | undefined =>
    typeof cause === "object" && cause !== null && "code" in cause && typeof cause.code === "string"
      ? cause.code
      : undefined;

  const exec: ExecFilePort = {
    run(executable, args, options) {
      return new Promise((resolve, reject) => {
        execFile(executable, args, {
          cwd: options.cwd,
          timeout: options.timeoutMs,
          maxBuffer: options.maxBytes,
          windowsHide: true,
        }, (error, stdout, stderr) => {
          if (error) reject(new ExecFailure(error.message, errorCode(error), { cause: error }));
          else resolve({ stdout, stderr });
        });
      });
    },
  };

  const desktopFs: DesktopFsPort = {
    async read(target) {
      try {
        return await fs.readFile(target, "utf8");
      } catch (cause) {
        if (errorCode(cause) === "ENOENT") return null;
        throw cause;
      }
    },
    async backup(target) {
      try {
        await fs.access(target);
      } catch (cause) {
        if (errorCode(cause) === "ENOENT") return null;
        throw cause;
      }
      const backup = `${target}.backup-${new Date().toISOString().replace(/[:.]/g, "-")}`;
      await fs.copyFile(target, backup);
      return backup;
    },
    async atomicWrite(target, body, mode = 0o600) {
      await fs.mkdir(path.dirname(target), { recursive: true });
      const temporary = `${target}.tmp-${nodeProcess.pid}-${Date.now()}`;
      try {
        const handle = await fs.open(temporary, "wx", mode);
        try {
          await handle.writeFile(body, "utf8");
          await handle.sync();
        } finally {
          await handle.close();
        }
        await fs.chmod(temporary, mode).catch(() => {});
        await fs.rename(temporary, target);
      } catch (cause) {
        await fs.rm(temporary, { force: true }).catch(() => {});
        throw cause;
      }
    },
    async writeBinary(target, data) {
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, data);
    },
  };

  const os = nodeRequire("node:os") as typeof import("node:os");
  const electron = nodeRequire("electron") as { shell: { openPath(target: string): Promise<string> } };
  const openPath = async (target: string): Promise<void> => {
    const failure = await electron.shell.openPath(target);
    if (failure) throw new Error(failure);
  };

  let cliRuntime: CliRuntime | undefined;
  const locate = async (binary: string) => (await (cliRuntime ??= createNodeCliRuntime()).locate?.(binary)) ?? null;

  return new DesktopRuntime({ exec, fs: desktopFs, platform, homeDir, env, execDir, bridge, vault, tempDir: os.tmpdir(), openPath, locate, agentRelease });
}

export function createNodeManagedProcessPort(): ManagedProcessPort {
  const nodeRequire = (window as { require: (module: string) => unknown }).require;
  const { spawn } = nodeRequire("node:child_process") as typeof import("node:child_process");
  return managedProcessPortFromSpawn(spawn as unknown as SpawnPort, window);
}
