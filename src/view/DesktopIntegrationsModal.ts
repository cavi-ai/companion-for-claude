import { App, Modal } from "obsidian";
import { CLI_HOSTS, CLI_HOST_CONFIG_FILES, CLI_HOST_LABELS, type CliHost } from "../integrations/cliHosts";
import type { DesktopIntegrationViewState } from "../integrations/desktopCoordinator";
import { OBSIDIAN_CLI_UNREACHABLE, obsidianCliInstallHint, type DesktopPlatform, type ProbeResult } from "../integrations/desktop";
import type { GlobalSkillHostId } from "../integrations/skillTemplate";

export interface DesktopIntegrationsController {
  snapshot(): DesktopIntegrationViewState;
  subscribe(listener: (state: DesktopIntegrationViewState) => void): () => void;
  refresh(): Promise<void>;
  setupClaudeCode(confirm: () => Promise<boolean>): Promise<void>;
  connectClaudeDesktop(confirm: () => Promise<boolean>): Promise<void>;
  connectCliHost(host: CliHost, confirm: () => Promise<boolean>): Promise<void>;
  installVaultSkill?(hostIds?: readonly GlobalSkillHostId[]): Promise<void>;
  openTerminal(): Promise<void>;
  dispose(): void;
}

export interface DesktopIntegrationsModalDependencies {
  controller: DesktopIntegrationsController;
  mobile: boolean;
  openConnectionSettings(): void;
  openBridgeSettings(): void;
  /** Opens Obsidian's own General settings, where the CLI switch lives. */
  openObsidianCliSettings(): void;
  confirm(target: "claude-code" | "claude-desktop" | CliHost, message: string): Promise<boolean>;
  claudeDesktopConfigPath?: string;
  platform: DesktopPlatform;
  closed?(): void;
}

/** An installed-but-failing binary reads as "unreachable", never "not found". */
function probeLabel(probe: ProbeResult): string {
  if (probe.available) return probe.version ?? "available";
  return probe.state === "unreachable" ? "installed, not responding" : "not found";
}

const CLAUDE_CODE_DISCLOSURE = "For this vault only: adds cavi-ai/plugins when Claude Code does not know it, installs or enables obsidian-agent@cavi-ai in the vault's .claude/settings.json, and registers Companion's loopback vault tools (obsidian-vault) in the vault's .mcp.json when the MCP bridge is on. Nothing is written to Claude Code's user settings.";
const CLAUDE_DESKTOP_DISCLOSURE = "Enables Companion's read-only loopback bridge, saves its address and token to a file only your user account can read, and opens the Obsidian vault extension in Claude Desktop to install. Replaces the obsidian-vault entry earlier versions wrote to Claude Desktop's configuration. Calling a vault tool opens Obsidian when it is closed.";
const cliHostDisclosure = (host: CliHost): string =>
  `Enables Companion's read-only loopback bridge, saves its address and token to a file only your user account can read, writes a small connector beside it, and registers that connector as obsidian-vault in this vault's ${CLI_HOST_CONFIG_FILES[host].join("/")}, never ${CLI_HOST_LABELS[host]}'s user config.${host === "codex" ? " Codex loads it once you trust the vault folder." : ""} Runs with Node.js; calling a vault tool opens Obsidian when it is closed.`;

export class DesktopIntegrationsModal extends Modal {
  private unsubscribe: (() => void) | null = null;

  constructor(
    app: App,
    private readonly deps: DesktopIntegrationsModalDependencies,
  ) {
    super(app);
  }

  override onOpen(): void {
    this.titleEl.setText("Desktop integrations");
    if (this.deps.mobile) {
      this.contentEl.empty();
      this.contentEl.addClass("cc-desktop-integrations-modal");
      this.contentEl.createEl("p", {
        text: "Claude Code terminals and the Claude Desktop MCP bridge are desktop-only. Companion chat and agent mode continue to work on mobile without MCP.",
      });
      return;
    }
    this.unsubscribe = this.deps.controller.subscribe((state) => this.render(state));
    this.render(this.deps.controller.snapshot());
    void this.deps.controller.refresh();
  }

  override onClose(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.deps.controller.dispose();
    this.contentEl.empty();
    this.deps.closed?.();
  }

  private render(state: DesktopIntegrationViewState): void {
    const root = this.contentEl;
    root.empty();
    root.addClass("cc-desktop-integrations-modal");

    const companion = root.createEl("section", { cls: "cc-desktop-integration-card" });
    companion.createEl("h3", { text: "Companion" });
    companion.createEl("p", { text: "In-app chat and agent mode do not require MCP." });
    companion.createDiv({
      cls: `cc-desktop-integration-state ${state.providerReady ? "is-ready" : "is-needed"}`,
      text: state.providerReady ? "Provider ready" : "Connect a provider to start chatting",
    });
    if (!state.providerReady) {
      this.action(companion, "Open connection settings", false, () => {
        this.close();
        this.deps.openConnectionSettings();
      });
    }

    const claudeCode = root.createEl("section", { cls: "cc-desktop-integration-card" });
    claudeCode.createEl("h3", { text: "Claude Code" });
    claudeCode.createEl("p", { text: "Uses the official Obsidian CLI by default. No MCP server is required." });
    claudeCode.createEl("p", { cls: "cc-desktop-integration-disclosure", text: CLAUDE_CODE_DISCLOSURE });
    const inspection = state.inspection;
    if (inspection) {
      claudeCode.createDiv({
        cls: "cc-desktop-integration-state",
        text: `Claude Code: ${probeLabel(inspection.claude)} · Obsidian CLI: ${probeLabel(inspection.obsidian)}`,
      });
      // "not found" for a CLI that is installed but unreachable sends the user
      // after the wrong fix, so the remediation is spelled out here.
      if (inspection.obsidian.state === "unreachable") {
        claudeCode.createEl("p", { cls: "cc-desktop-integration-disclosure", text: OBSIDIAN_CLI_UNREACHABLE });
      } else if (inspection.obsidian.state === "missing") {
        claudeCode.createEl("p", {
          cls: "cc-desktop-integration-disclosure",
          text: `The Obsidian CLI is not installed. ${obsidianCliInstallHint(this.deps.platform)}`,
        });
      }
      // Obsidian owns the switch and the elevated Register that places the
      // command, so the most Companion can do is land the user on them.
      if (!inspection.obsidian.available && !this.deps.mobile) {
        this.action(claudeCode, "Open Obsidian CLI settings", false, () => this.deps.openObsidianCliSettings());
      }
      if (!inspection.bridge.enabled) {
        claudeCode.createEl("p", {
          cls: "cc-desktop-integration-disclosure",
          text: "Turn on the MCP bridge to give Claude Code Companion's vault tools.",
        });
      }
    }
    const codeBusy = state.status === "loading" && state.operation === "claude-code";
    const agentReady = !!inspection?.pluginInstalled && !!inspection.pluginEnabled;
    const bridgePending = !!inspection?.bridge.enabled && !inspection.bridge.registered;
    if (!agentReady || bridgePending) {
      this.action(claudeCode, agentReady ? "Connect vault tools to Claude Code" : "Set up Claude Code", codeBusy, () => {
        void this.deps.controller.setupClaudeCode(() => this.deps.confirm("claude-code", CLAUDE_CODE_DISCLOSURE));
      });
    }
    if (inspection?.pluginInstalled && inspection.pluginEnabled && inspection.obsidian.available) {
      this.action(claudeCode, "Open terminal at vault", state.status === "loading" && state.operation === "terminal", () => {
        void this.deps.controller.openTerminal();
      });
    }

    const desktop = root.createEl("section", { cls: "cc-desktop-integration-card" });
    desktop.createEl("h3", { text: "Claude Desktop" });
    desktop.createEl("p", { text: "Claude Desktop is the integration that needs Companion's MCP bridge." });
    const desktopDisclosure = this.deps.claudeDesktopConfigPath
      ? `${CLAUDE_DESKTOP_DISCLOSURE} Configuration: ${this.deps.claudeDesktopConfigPath}`
      : CLAUDE_DESKTOP_DISCLOSURE;
    desktop.createEl("p", { cls: "cc-desktop-integration-disclosure", text: desktopDisclosure });
    this.action(desktop, "Connect Claude Desktop", state.status === "loading" && state.operation === "claude-desktop", () => {
      void this.deps.controller.connectClaudeDesktop(() => this.deps.confirm("claude-desktop", desktopDisclosure));
    });

    const agents = root.createEl("section", { cls: "cc-desktop-integration-card" });
    agents.createEl("h3", { text: "Codex and Antigravity" });
    agents.createEl("p", { text: "Gives the Codex and Antigravity command-line agents Companion's vault tools." });
    for (const host of CLI_HOSTS) {
      const label = CLI_HOST_LABELS[host];
      const entry = state.hosts?.find((candidate) => candidate.host === host);
      if (entry) {
        agents.createDiv({
          cls: `cc-desktop-integration-state ${entry.registered ? "is-ready" : ""}`.trim(),
          text: `${label}: ${probeLabel(entry.probe)}${entry.registered ? " · vault tools connected" : ""}`,
        });
      }
      if (entry?.probe.available) {
        this.action(agents, entry.registered ? `Reconnect ${label}` : `Connect ${label}`, state.status === "loading" && state.operation === host, () => {
          this.connectHost(host);
        });
      }
    }

    if (this.deps.controller.installVaultSkill) {
      const skill = root.createEl("section", { cls: "cc-desktop-integration-card" });
      skill.createEl("h3", { text: "Cross-project vault skill" });
      skill.createEl("p", {
        text: "Installs the companion-vault CLI and a compact global SKILL.md across agent harnesses for on-demand recall with zero idle MCP schema cost.",
      });
      skill.createEl("p", {
        cls: "cc-desktop-integration-disclosure",
        text: "Writes only companion-vault.mjs and SKILL.md files. Never writes bearer tokens or modifies user MCP configs.",
      });
      const vaultSkill = state.vaultSkill;
      if (vaultSkill) {
        const installedCount = vaultSkill.hosts.filter((h) => h.installed).length;
        skill.createDiv({
          cls: `cc-desktop-integration-state ${vaultSkill.cliInstalled && installedCount > 0 ? "is-ready" : ""}`.trim(),
          text: `CLI: ${vaultSkill.cliInstalled ? "installed" : "not installed"} · Skills: ${installedCount}/${vaultSkill.hosts.length} hosts`,
        });
      }
      const installLabel = vaultSkill?.cliInstalled ? "Reinstall vault skill" : "Install vault skill";
      this.action(skill, installLabel, state.status === "loading" && state.operation === "vault-skill", () => {
        void this.deps.controller.installVaultSkill?.();
      });
    }

    if (state.message) {
      root.createDiv({
        cls: "cc-desktop-integration-status",
        text: state.message,
        attr: { role: "status", "aria-live": "polite" },
      });
    }
    if (state.error) {
      const error = root.createDiv({ cls: "cc-desktop-integration-error", attr: { role: "alert" } });
      error.createEl("p", { text: state.error.message });
      if (state.error.recovery === "open-bridge-settings") {
        this.action(error, "Open bridge settings", false, () => {
          this.close();
          this.deps.openBridgeSettings();
        });
      } else if (state.error.recovery === "retry-refresh") {
        this.action(error, "Check again", false, () => { void this.deps.controller.refresh(); });
      } else if (state.error.recovery === "retry-claude-code") {
        this.action(error, "Retry Claude Code", false, () => {
          void this.deps.controller.setupClaudeCode(() => this.deps.confirm("claude-code", CLAUDE_CODE_DISCLOSURE));
        });
      } else if (state.error.recovery === "retry-codex" || state.error.recovery === "retry-agy") {
        const host: CliHost = state.error.recovery === "retry-codex" ? "codex" : "agy";
        this.action(error, `Retry ${CLI_HOST_LABELS[host]}`, false, () => this.connectHost(host));
      } else if (state.error.recovery === "retry-vault-skill") {
        this.action(error, "Retry vault skill", false, () => {
          void this.deps.controller.installVaultSkill?.();
        });
      } else {
        this.action(error, "Retry Claude Desktop", false, () => {
          void this.deps.controller.connectClaudeDesktop(() => this.deps.confirm("claude-desktop", desktopDisclosure));
        });
      }
    }
  }

  private connectHost(host: CliHost): void {
    void this.deps.controller.connectCliHost(host, () => this.deps.confirm(host, cliHostDisclosure(host)));
  }

  private action(parent: HTMLElement, label: string, disabled: boolean, action: () => void): HTMLButtonElement {
    const button = parent.createEl("button", { text: label, attr: { type: "button" } });
    button.disabled = disabled;
    button.addEventListener("click", action);
    return button;
  }
}
