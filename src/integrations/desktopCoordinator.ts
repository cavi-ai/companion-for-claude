import type { AgentInstallInspection, AgentInstallPreview, AgentReleaseRevision, ConfirmAgentInstall, InstallerHost } from "./agentInstaller";
import { installerHost } from "./hosts";
import { CLI_HOST_LABELS, type CliHost, type CliHostInspection } from "./cliHosts";
import { sanitizeDesktopError, type ClaudeCodeInspection } from "./desktop";
import type {
  BridgeConnectionInput,
  ClaudeDesktopInstallInput,
  ClaudeDesktopInstallResult,
  TerminalLaunchResult,
  VaultSkillInspection,
  VaultSkillInstallResult,
} from "./desktopRuntime";
import type { GlobalSkillHostId } from "./skillTemplate";

export interface DesktopIntegrationRuntime {
  inspectClaudeCode(): Promise<ClaudeCodeInspection>;
  setupClaudeCode(): Promise<ClaudeCodeInspection>;
  installClaudeDesktop(input: ClaudeDesktopInstallInput): Promise<ClaudeDesktopInstallResult>;
  refreshConnection?(input: BridgeConnectionInput): Promise<boolean>;
  inspectCliHosts?(): Promise<CliHostInspection[]>;
  connectCliHost?(host: CliHost, input: BridgeConnectionInput): Promise<CliHostInspection>;
  inspectAgentInstalls?(): Promise<AgentInstallInspection>;
  previewAgentInstall?(host: InstallerHost, approve: (release: AgentReleaseRevision) => Promise<boolean>, signal: AbortSignal): Promise<AgentInstallPreview | null>;
  applyAgentInstall?(preview: AgentInstallPreview, signal: AbortSignal): Promise<void>;
  inspectVaultSkill?(): Promise<VaultSkillInspection>;
  installVaultSkill?(hostIds?: readonly GlobalSkillHostId[]): Promise<VaultSkillInstallResult>;
  openTerminalAtVault(path: string): Promise<TerminalLaunchResult>;
  resolveClaudeCodeExecutable?(): Promise<string>;
}

export type DesktopIntegrationStatus = "idle" | "loading" | "ready" | "error";
export type DesktopRecovery = "retry-refresh" | "retry-claude-code" | "retry-claude-desktop" | "retry-codex" | "retry-agy" | "retry-vault-skill" | "open-bridge-settings" | `retry-install-${InstallerHost}`;

export interface DesktopIntegrationViewState {
  status: DesktopIntegrationStatus;
  providerReady: boolean;
  operation?: "refresh" | "claude-code" | "claude-desktop" | "vault-skill" | "terminal" | CliHost | `install-${InstallerHost}`;
  inspection?: ClaudeCodeInspection;
  /** The agent CLIs Companion can connect, as last checked. */
  hosts?: CliHostInspection[];
  /** The hosts obsidian-agent's own installer covers, as last checked. */
  agentInstalls?: AgentInstallInspection;
  /** Cross-project `companion-vault` CLI and global SKILL.md installation state. */
  vaultSkill?: VaultSkillInspection;
  message?: string;
  error?: { message: string; recovery: DesktopRecovery };
  claudeDesktopConfigPath?: string;
}

export interface DesktopIntegrationCoordinatorOptions {
  runtime: DesktopIntegrationRuntime;
  providerReady(): boolean;
  vaultPath: string;
  /** The vault's name; the Claude Desktop extension opens the vault by it when Obsidian is closed. */
  vaultName?: string;
  prepareClaudeDesktopBridge(): Promise<{ port: number; token: string }>;
  copy(text: string): Promise<void>;
}

type Listener = (state: DesktopIntegrationViewState) => void;

export class DesktopIntegrationCoordinator {
  private state: DesktopIntegrationViewState;
  private readonly listeners = new Set<Listener>();
  private readonly installerLifetime = new AbortController();
  private generation = 0;
  private disposed = false;
  private refreshInFlight: Promise<void> | null = null;
  private mutationInFlight: Promise<void> | null = null;

  constructor(private readonly options: DesktopIntegrationCoordinatorOptions) {
    this.state = { status: "idle", providerReady: options.providerReady() };
  }

  snapshot(): DesktopIntegrationViewState {
    return {
      ...this.state,
      ...(this.state.inspection ? { inspection: structuredClone(this.state.inspection) } : {}),
      ...(this.state.hosts ? { hosts: structuredClone(this.state.hosts) } : {}),
      ...(this.state.agentInstalls ? { agentInstalls: structuredClone(this.state.agentInstalls) } : {}),
      ...(this.state.vaultSkill ? { vaultSkill: structuredClone(this.state.vaultSkill) } : {}),
      ...(this.state.error ? { error: { ...this.state.error } } : {}),
    };
  }

  subscribe(listener: Listener): () => void {
    if (this.disposed) return () => undefined;
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  refresh(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (this.refreshInFlight) return this.refreshInFlight;
    const generation = this.generation;
    this.setState({ status: "loading", operation: "refresh", providerReady: this.options.providerReady(), message: "Checking desktop integrations…" });
    const task = (async () => {
      try {
        const [inspection, hosts, agentInstalls, vaultSkill] = await Promise.all([
          this.options.runtime.inspectClaudeCode(),
          this.options.runtime.inspectCliHosts?.(),
          this.options.runtime.inspectAgentInstalls?.(),
          this.options.runtime.inspectVaultSkill?.(),
        ]);
        if (!this.isCurrent(generation)) return;
        this.setState({
          status: "ready",
          providerReady: this.options.providerReady(),
          inspection,
          ...(hosts ? { hosts } : {}),
          ...(agentInstalls ? { agentInstalls } : {}),
          ...(vaultSkill ? { vaultSkill } : {}),
          message: inspection.pluginInstalled && inspection.pluginEnabled
            ? "Claude Code and obsidian-agent are ready."
            : "Companion is ready independently; optional desktop integrations can be set up below.",
        });
      } catch (cause) {
        if (!this.isCurrent(generation)) return;
        this.setError(cause, "retry-refresh");
      }
    })();
    const tracked = task.finally(() => {
      if (this.refreshInFlight === tracked) this.refreshInFlight = null;
    });
    this.refreshInFlight = tracked;
    return tracked;
  }

  setupClaudeCode(confirm: () => Promise<boolean>): Promise<void> {
    return this.runMutation("claude-code", "Setting up Claude Code…", "retry-claude-code", async (generation) => {
      if (!(await confirm()) || !this.isCurrent(generation)) return;
      const inspection = await this.options.runtime.setupClaudeCode();
      if (!this.isCurrent(generation)) return;
      this.setState({
        status: "ready",
        providerReady: this.options.providerReady(),
        inspection,
        message: "Claude Code and obsidian-agent are ready.",
      });
    });
  }

  connectClaudeDesktop(confirm: () => Promise<boolean>): Promise<void> {
    return this.runMutation("claude-desktop", "Connecting Claude Desktop…", "retry-claude-desktop", async (generation) => {
      if (!(await confirm()) || !this.isCurrent(generation)) return;
      let bridge: { port: number; token: string };
      try {
        bridge = await this.options.prepareClaudeDesktopBridge();
      } catch (cause) {
        if (this.isCurrent(generation)) this.setError(cause, "open-bridge-settings");
        return;
      }
      try {
        const vault = { name: this.options.vaultName ?? "", path: this.options.vaultPath };
        const result = await this.options.runtime.installClaudeDesktop({ ...bridge, vault });
        if (!this.isCurrent(generation)) return;
        this.setState({
          status: "ready",
          providerReady: this.options.providerReady(),
          message: "Claude Desktop is showing the Obsidian vault extension. Click Install; it connects to this vault on its own.",
          claudeDesktopConfigPath: result.configPath,
        });
      } catch (cause) {
        throw new Error(
          sanitizeDesktopError(cause instanceof Error ? cause.message : String(cause), [bridge.token]),
          { cause },
        );
      }
    });
  }

  connectCliHost(host: CliHost, confirm: () => Promise<boolean>): Promise<void> {
    const label = CLI_HOST_LABELS[host];
    return this.runMutation(host, `Connecting ${label}…`, host === "codex" ? "retry-codex" : "retry-agy", async (generation) => {
      if (!(await confirm()) || !this.isCurrent(generation)) return;
      const runtime = this.options.runtime;
      if (!runtime.connectCliHost) throw new Error(`${label} cannot be connected on this device.`);
      let bridge: { port: number; token: string };
      try {
        bridge = await this.options.prepareClaudeDesktopBridge();
      } catch (cause) {
        if (this.isCurrent(generation)) this.setError(cause, "open-bridge-settings");
        return;
      }
      try {
        const vault = { name: this.options.vaultName ?? "", path: this.options.vaultPath };
        const result = await runtime.connectCliHost(host, { ...bridge, vault });
        if (!this.isCurrent(generation)) return;
        this.setState({
          status: "ready",
          providerReady: this.options.providerReady(),
          hosts: (this.state.hosts ?? []).filter((entry) => entry.host !== host).concat(result),
          message: `${label} has the vault tools as obsidian-vault in this vault. Start a new ${label} session in the vault folder to use them.`,
        });
      } catch (cause) {
        throw new Error(sanitizeDesktopError(cause instanceof Error ? cause.message : String(cause), [bridge.token]), { cause });
      }
    });
  }

  installAgent(host: InstallerHost, confirm: ConfirmAgentInstall): Promise<void> {
    const { label, install } = installerHost(host);
    return this.runMutation(`install-${host}`, `Preparing obsidian-agent for ${label}…`, `retry-install-${host}`, async (generation) => {
      const runtime = this.options.runtime;
      if (!runtime.previewAgentInstall || !runtime.applyAgentInstall) throw new Error("obsidian-agent cannot be installed on this device.");
      const { signal } = this.installerLifetime;
      const preview = await runtime.previewAgentInstall(host, (release) => confirm({ phase: "preview", release }), signal);
      if (!preview || !this.isCurrent(generation) || !(await confirm({ phase: "apply", preview })) || !this.isCurrent(generation)) return;
      await runtime.applyAgentInstall(preview, signal);
      const agentInstalls = await runtime.inspectAgentInstalls?.();
      if (!this.isCurrent(generation)) return;
      this.setState({
        status: "ready",
        providerReady: this.options.providerReady(),
        ...(agentInstalls ? { agentInstalls } : {}),
        message: `obsidian-agent ${preview.release.tag} is ${install.note ? "staged" : "installed"} for ${label} in ${preview.destination}.${install.note ? ` ${install.note}` : ""}`,
      });
    });
  }

  installVaultSkill(hostIds?: readonly GlobalSkillHostId[]): Promise<void> {
    return this.runMutation("vault-skill", "Installing cross-project vault skill…", "retry-vault-skill", async (generation) => {
      const runtime = this.options.runtime;
      if (!runtime.installVaultSkill) throw new Error("Cross-project vault skill cannot be installed on this device.");
      const result = await runtime.installVaultSkill(hostIds);
      const vaultSkill = await runtime.inspectVaultSkill?.();
      if (!this.isCurrent(generation)) return;
      this.setState({
        status: "ready",
        providerReady: this.options.providerReady(),
        ...(vaultSkill ? { vaultSkill } : {}),
        message: `Installed companion-vault CLI and ${result.installedPaths.length} global SKILL.md file(s). No tokens or MCP configs were changed.`,
      });
    });
  }

  openTerminal(): Promise<void> {
    return this.runMutation("terminal", "Opening a terminal at this vault…", "retry-claude-code", async (generation) => {
      const result = await this.options.runtime.openTerminalAtVault(this.options.vaultPath);
      if (!this.isCurrent(generation)) return;
      if (result.opened) {
        this.setState({ status: "ready", providerReady: this.options.providerReady(), message: "Terminal opened at this vault. Run claude to begin." });
        return;
      }
      if (!result.instruction) throw new Error("No supported terminal launcher was found.");
      await this.options.copy(result.instruction);
      if (!this.isCurrent(generation)) return;
      this.setState({ status: "ready", providerReady: this.options.providerReady(), message: "No supported terminal launcher was found, so the safe launch command was copied." });
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.generation += 1;
    this.installerLifetime.abort();
    this.listeners.clear();
  }

  private runMutation(
    operation: NonNullable<DesktopIntegrationViewState["operation"]>,
    message: string,
    recovery: DesktopRecovery,
    action: (generation: number) => Promise<void>,
  ): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (this.mutationInFlight) return this.mutationInFlight;
    const generation = this.generation;
    this.setState({ status: "loading", operation, providerReady: this.options.providerReady(), message });
    const task = (async () => {
      try {
        await action(generation);
        if (this.isCurrent(generation) && this.state.status === "loading") {
          this.setState({ status: "idle", providerReady: this.options.providerReady() });
        }
      } catch (cause) {
        if (this.isCurrent(generation)) this.setError(cause, recovery);
      }
    })();
    const tracked = task.finally(() => {
      if (this.mutationInFlight === tracked) this.mutationInFlight = null;
    });
    this.mutationInFlight = tracked;
    return tracked;
  }

  private isCurrent(generation: number): boolean {
    return !this.disposed && generation === this.generation;
  }

  private setError(cause: unknown, recovery: DesktopRecovery): void {
    const message = sanitizeDesktopError(cause instanceof Error ? cause.message : String(cause));
    this.setState({
      status: "error",
      providerReady: this.options.providerReady(),
      error: { message: message || "The desktop integration could not be completed.", recovery },
    });
  }

  private setState(state: DesktopIntegrationViewState): void {
    if (this.disposed) return;
    // Preserve what was inspected through unrelated actions until refreshed or updated.
    const { inspection, hosts, agentInstalls, vaultSkill } = this.state;
    this.state = {
      ...(inspection ? { inspection } : {}),
      ...(hosts ? { hosts } : {}),
      ...(agentInstalls ? { agentInstalls } : {}),
      ...(vaultSkill ? { vaultSkill } : {}),
      ...state,
    };
    const snapshot = this.snapshot();
    for (const listener of this.listeners) listener(snapshot);
  }
}
