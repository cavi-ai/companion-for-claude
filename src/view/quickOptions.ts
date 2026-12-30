import { chatBackendForRuntime, chatBackendOptions } from "../providers/runtimeBackend";
import type { ResearchModel } from "../research/researchModel";

export type CompanionPage =
  | "chat"
  | "inbox"
  | "related"
  | "memory"
  | "research-desk"
  | "system";

export type ClipperStatus = "not-set-up" | "current" | "update-available";
export type QuickOptionKind = "toggle" | "select" | "text" | "status" | "action";

export interface QuickOptionChoice {
  value: string;
  label: string;
}

export interface QuickOptionDefinition {
  id: string;
  label: string;
  kind: QuickOptionKind;
  value?: string | boolean;
  description?: string;
  choices?: QuickOptionChoice[];
  actionLabel?: string;
}

export interface QuickOptionsState {
  isMobile?: boolean;
  needsConnection?: boolean;
  chatBackend: "claude" | "local" | "auto" | "custom" | "device" | "claude-cli" | "codex-cli" | "opencode-cli" | "agy-cli" | "acp-cli";
  chatModel: string;
  agentModeEnabled: boolean;
  vaultContextEnabled: boolean;
  memoryIngestOnSave: boolean;
  utilityBackend: "claude" | "ollama" | "custom";
  utilityEndpoint?: string;
  sourceEnrichOnCreate: boolean;
  sourceInboxFolder: string;
  sourceCaptureEnabled: boolean;
  clipperStatus: ClipperStatus;
  semanticEnabled: boolean;
  embeddingEngine: "builtin" | "ollama" | "custom";
  embeddingModel: string;
  embeddingHealth: string;
  indexHealth: string;
  memoryEnabled: boolean;
  memoryFolder: string;
  memoryAutoConsolidate: boolean;
  activeProject?: string;
  discoveryEnabled: boolean;
  researchModel: ResearchModel;
  researchModelLabel?: string;
}

export interface QuickOptionChange {
  id: string;
  value: string | boolean;
}

export interface QuickOptionAction {
  id: string;
  page: CompanionPage;
  activityId?: string;
}

const utilityBackends: QuickOptionChoice[] = [
  { value: "claude", label: "Claude" },
  { value: "ollama", label: "Ollama" },
  { value: "custom", label: "Custom endpoint" },
];

const embeddingEngines: QuickOptionChoice[] = [
  { value: "builtin", label: "Built in" },
  { value: "ollama", label: "Ollama" },
  { value: "custom", label: "Custom endpoint" },
];

const researchModels: QuickOptionChoice[] = [
  { value: "chat", label: "Same as chat" },
  { value: "claude", label: "Claude API" },
  { value: "local", label: "Local model" },
  { value: "off", label: "Off" },
];

const allSettings = (): QuickOptionDefinition => ({ id: "all-settings", label: "Open all settings", kind: "action" });
const desktopIntegrations = (): QuickOptionDefinition => ({ id: "desktop-integrations", label: "Desktop integrations", kind: "action" });
const connectCompanion = (): QuickOptionDefinition => ({ id: "connect-companion", label: "Connect Companion…", kind: "action" });

const utilityBackend = (state: QuickOptionsState): QuickOptionDefinition => ({
  id: "utility-backend",
  label: "Utility backend",
  kind: "select",
  value: state.utilityBackend,
  choices: utilityBackends,
  ...(state.utilityEndpoint ? { description: state.utilityEndpoint } : {}),
});

const researchModel = (state: QuickOptionsState): QuickOptionDefinition => ({
  id: "research-model",
  label: "Research model",
  kind: "select",
  value: state.researchModel,
  choices: researchModels,
  ...(state.researchModelLabel ? { description: state.researchModelLabel } : {}),
});

const activeProject = (state: QuickOptionsState): QuickOptionDefinition => ({
  id: "active-project",
  label: "Active project",
  kind: "status",
  value: state.activeProject ?? "No project selected",
});

export function quickOptionsFor(page: CompanionPage, state: QuickOptionsState): QuickOptionDefinition[] {
  switch (page) {
    case "chat":
      return [
        ...(state.needsConnection ? [connectCompanion()] : []),
        { id: "chat-backend", label: "Chat backend", kind: "select", value: chatBackendForRuntime(state.chatBackend, state.isMobile ?? false), choices: Object.entries(chatBackendOptions(state.isMobile ?? false)).map(([value, label]) => ({ value, label })), description: state.chatModel },
        { id: "agent-mode", label: "Agent mode", kind: "toggle", value: state.agentModeEnabled },
        { id: "vault-context", label: "Vault search in new chats", kind: "toggle", value: state.vaultContextEnabled },
        { id: "memory-capture", label: "Capture sessions on save", kind: "toggle", value: state.memoryIngestOnSave },
        ...(state.isMobile ? [] : [desktopIntegrations()]),
        allSettings(),
      ];
    case "system":
      return [{ id: "refresh-system", label: "Refresh system status", kind: "action" }, ...(state.isMobile ? [] : [desktopIntegrations()]), allSettings()];
    case "inbox": {
      const clipperLabel = state.clipperStatus === "not-set-up" ? "Set up templates" : state.clipperStatus === "update-available" ? "Update templates" : "View templates";
      const clipperValue = state.clipperStatus === "not-set-up" ? "Not set up" : state.clipperStatus === "update-available" ? "Update available" : "Current";
      return [
        utilityBackend(state),
        { id: "auto-enrich", label: "Auto-enrich new clips", kind: "toggle", value: state.sourceEnrichOnCreate },
        { id: "inbox-folder", label: "Inbox folder", kind: "text", value: state.sourceInboxFolder },
        { id: "source-capture", label: "Source capture", kind: "toggle", value: state.sourceCaptureEnabled },
        { id: "clipper-schemas", label: "Web Clipper templates", kind: "status", value: clipperValue, actionLabel: clipperLabel },
        { id: "embedding-health", label: "Embedding health", kind: "status", value: state.embeddingHealth, actionLabel: "Review" },
        ...(state.isMobile ? [] : [desktopIntegrations()]),
        allSettings(),
      ];
    }
    case "related":
      return [
        { id: "semantic-search", label: "Semantic search", kind: "toggle", value: state.semanticEnabled },
        { id: "embedding-engine", label: "Embedding engine", kind: "select", value: state.embeddingEngine, choices: embeddingEngines },
        { id: "embedding-model", label: "Embedding model", kind: "status", value: state.embeddingModel },
        { id: "index-health", label: "Index health", kind: "status", value: state.indexHealth },
        { id: "rebuild-index", label: "Build or rebuild index", kind: "action" },
        ...(state.isMobile ? [] : [desktopIntegrations()]),
        allSettings(),
      ];
    case "memory":
      return [
        { id: "memory-enabled", label: "Session memory", kind: "toggle", value: state.memoryEnabled },
        { id: "memory-folder", label: "Memory folder", kind: "text", value: state.memoryFolder },
        { id: "memory-capture", label: "Capture sessions on save", kind: "toggle", value: state.memoryIngestOnSave },
        { id: "consolidate-memory", label: state.memoryAutoConsolidate ? "Consolidate memory now" : "Build memory summary", kind: "action" },
        ...(state.isMobile ? [] : [desktopIntegrations()]),
        allSettings(),
      ];
    case "research-desk":
      return [
        activeProject(state),
        researchModel(state),
        { id: "discovery-enabled", label: "Scholarly discovery", kind: "toggle", value: state.discoveryEnabled },
        { id: "clippings-inbox", label: "Open clippings inbox", kind: "action" },
        ...(state.isMobile ? [] : [desktopIntegrations()]),
        allSettings(),
      ];
  }
}
