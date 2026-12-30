// The agent hosts Companion works with, and what it can do with each: run chat
// turns, register the vault bridge, show a connection snippet, install the plugin,
// list the sessions it recorded.

import { acpBackend } from "../cli/backends/acp";
import { agyBackend } from "../cli/backends/agy";
import { claudeBackend } from "../cli/backends/claude";
import { codexBackend } from "../cli/backends/codex";
import { opencodeBackend } from "../cli/backends/opencode";
import type { CliBackend } from "../cli/backends/types";
import type { CliRuntime } from "../cli/runtime";
import { antigravityCommand, claudeCodeCommand, claudeDesktopConfig, codexConfig, geminiConfig, opencodeConfig, type BridgeInfo } from "../mcp/clientConfig";
import type { SessionReader } from "../memory/sessions";
import { installerPlan, type InstallerHost, type InstallerInput } from "./agentInstaller";
import { CLI_HOST_CONFIG_FILES, type CliHost } from "./cliHosts";
import { claudeCodeSetupPlan, DesktopIntegrationError, type CommandSpec } from "./desktop";

/** Registers obsidian-vault in the host's config file inside the vault. */
export interface HostBridge {
  host: CliHost;
  /** Path segments relative to the vault. */
  configFile: readonly string[];
  /** Shown with the registration disclosure. */
  note?: string;
}

/** Text the user pastes to connect the host to the bridge. */
export interface HostSnippet {
  /** Place among the snippet rows. */
  position: number;
  build(info: BridgeInfo): string;
  instructions?: string;
}

/** Installs obsidian-agent with the host's own marketplace commands. */
export interface MarketplaceInstall {
  route: "marketplace";
  plan: typeof claudeCodeSetupPlan;
}

/** Installs obsidian-agent with the installer that project ships. */
export interface InstallerInstall {
  route: "installer";
  host: InstallerHost;
  /** The folder the installer writes to, as path segments under the home folder. */
  folder: readonly string[];
  plan(input: InstallerInput): CommandSpec[];
  /** Set when the installer only stages the package: what activates it. */
  note?: string;
}

export type HostInstall = MarketplaceInstall | InstallerInstall;

/** Reads the sessions the host recorded. Desktop only: `open` loads Node. */
export interface HostSessions {
  /** Where the sessions come from, shown beside the setting that selects the host. */
  source: string;
  open(ports: { vaultPath: string; cliRuntime: CliRuntime | null }): Promise<SessionReader>;
}

export interface HostRecord {
  id: "claude-code" | "claude-desktop" | "codex" | "opencode" | "antigravity" | "gemini-cli" | "acp";
  label: string;
  chat?: CliBackend;
  /** Command line that starts the host as an Agent Client Protocol agent, from its own documentation. */
  acpCommand?: string;
  bridge?: HostBridge;
  snippet?: HostSnippet;
  install?: HostInstall;
  sessions?: HostSessions;
}

export const AGENT_HOSTS: readonly HostRecord[] = [
  {
    id: "claude-code",
    label: claudeBackend.label,
    chat: claudeBackend,
    snippet: { position: 1, build: claudeCodeCommand },
    install: { route: "marketplace", plan: claudeCodeSetupPlan },
    sessions: {
      source: "Reads the transcripts in your Claude projects folder.",
      async open() {
        const [{ claudeCodeSessionReader }, { nodeSessionFiles, defaultProjectsRoot }] = await Promise.all([import("../memory/readers/claudeCode"), import("../memory/nodeReader")]);
        return claudeCodeSessionReader(nodeSessionFiles, defaultProjectsRoot());
      },
    },
  },
  {
    id: "claude-desktop",
    label: "Claude Desktop",
    snippet: { position: 2, build: claudeDesktopConfig },
  },
  {
    id: "codex",
    label: codexBackend.label,
    chat: codexBackend,
    bridge: { host: "codex", configFile: CLI_HOST_CONFIG_FILES.codex, note: "Codex loads it once you trust the vault folder." },
    snippet: {
      position: 4,
      build: codexConfig,
      instructions: "Paste into ~/.codex/config.toml. Replace any existing obsidian-vault entry.",
    },
    install: {
      route: "installer",
      host: "codex",
      folder: ["plugins", "obsidian-agent"],
      plan: installerPlan("codex", codexBackend.label),
      note: "Staging does not activate the plugin: install it in Codex from the CAVI marketplace or a Codex marketplace you configured.",
    },
    sessions: {
      source: "Reads the session files in your Codex folder.",
      async open() {
        const [{ codexSessionReader }, { nodeRolloutFiles, codexSessionsRoot }] = await Promise.all([import("../memory/readers/codex"), import("../memory/nodeReader")]);
        return codexSessionReader(nodeRolloutFiles, codexSessionsRoot());
      },
    },
  },
  {
    id: "opencode",
    label: opencodeBackend.label,
    chat: opencodeBackend,
    // https://opencode.ai/docs/acp/
    acpCommand: "opencode acp",
    snippet: {
      position: 5,
      build: opencodeConfig,
      instructions: "Merge into ~/.config/opencode/opencode.json. Replace any existing obsidian-vault entry.",
    },
    install: { route: "installer", host: "opencode", folder: [".config", "opencode"], plan: installerPlan("opencode", opencodeBackend.label) },
    sessions: {
      source: "Asks the installed OpenCode for its sessions.",
      async open({ vaultPath, cliRuntime }) {
        if (!cliRuntime) throw new Error("OpenCode runs on desktop only.");
        const { opencodeSessionReader, opencodeRunner } = await import("../memory/readers/opencode");
        return opencodeSessionReader(opencodeRunner(cliRuntime, vaultPath));
      },
    },
  },
  {
    id: "antigravity",
    label: agyBackend.label,
    chat: agyBackend,
    bridge: { host: "agy", configFile: CLI_HOST_CONFIG_FILES.agy },
    snippet: { position: 3, build: antigravityCommand },
    install: { route: "installer", host: "agy", folder: [".gemini", "config", "plugins", "obsidian-agent"], plan: installerPlan("agy", agyBackend.label) },
  },
  {
    id: "gemini-cli",
    label: "Gemini CLI",
    // https://github.com/google-gemini/gemini-cli/blob/main/docs/cli/acp-mode.md
    acpCommand: "gemini --acp",
    snippet: {
      position: 6,
      build: geminiConfig,
      instructions: "Merge into ~/.gemini/settings.json. Replace any existing obsidian-vault entry.",
    },
  },
  {
    id: "acp",
    label: acpBackend.label,
    chat: acpBackend,
  },
];

type HostWith<K extends keyof HostRecord> = HostRecord & Required<Pick<HostRecord, K>>;

function hostsWith<K extends keyof HostRecord>(adapter: K): HostWith<K>[] {
  return AGENT_HOSTS.filter((host): host is HostWith<K> => host[adapter] !== undefined);
}

export const chatHosts = (): HostWith<"chat">[] => hostsWith("chat");
export const bridgeHosts = (): HostWith<"bridge">[] => hostsWith("bridge");
export const sessionHosts = (): HostWith<"sessions">[] => hostsWith("sessions");
export const acpHosts = (): HostWith<"acpCommand">[] => hostsWith("acpCommand");
export const snippetHosts = (): HostWith<"snippet">[] =>
  hostsWith("snippet").sort((a, b) => a.snippet.position - b.snippet.position);

export type InstallerHostRecord = HostWith<"chat"> & { install: InstallerInstall };
export const installerHosts = (): InstallerHostRecord[] =>
  chatHosts().filter((host): host is InstallerHostRecord => host.install?.route === "installer");

export function installerHost(id: InstallerHost): InstallerHostRecord {
  const host = installerHosts().find((entry) => entry.install.host === id);
  if (!host) throw new DesktopIntegrationError("Install obsidian-agent", `No registered host installs obsidian-agent as ${id}.`);
  return host;
}

/** The host's install adapter; throws when the host does not install by that route. */
export function hostInstall<R extends HostInstall["route"]>(id: HostRecord["id"], route: R): Extract<HostInstall, { route: R }> {
  const install = AGENT_HOSTS.find((host) => host.id === id)?.install;
  if (install?.route !== route) throw new DesktopIntegrationError("Install obsidian-agent", `${id} has no ${route} install.`);
  return install as Extract<HostInstall, { route: R }>;
}

/** The host a `chatBackend` setting runs through; undefined when it is not a CLI backend. */
export function hostForChatBackend(chatBackend: string): HostWith<"chat"> | undefined {
  return chatHosts().find((host) => host.chat.id === chatBackend);
}
