// Shared types for the Claude Companion plugin.

import type { HostRecord } from "./integrations/hosts";
import type { ResearchModel } from "./research/researchModel";
import { DEFAULT_DEVICE_MODEL } from "./device/models";
import { MODELS_DEV_URL } from "./models/modelsDev";
import type { TurnMediaReference, TurnContextAttachments } from "./chat/turnSources";
import type { CitationTarget } from "./chat/provenance";

export type ChatRole = "user" | "assistant";

export interface ChatMessage {
  role: ChatRole;
  /** Keep an interrupted exchange visible, but never replay it as a fresh instruction. */
  contextExcluded?: boolean;
  /** Raw markdown content of the message — what's sent to the model. */
  content: string;
  /**
   * Optional human-facing label shown in the chat instead of `content`. Used to
   * hide verbose internal instructions (e.g. the plan/artifact prompt templates)
   * behind a friendly line like "Generate implementation plan" — the model still
   * receives the full `content`.
   */
  display?: string;
  /** Labels of the context actually gathered for this request; display-only, never sent to the model. */
  contextSources?: string[];
  /** Original turn attachment references, never inline image/PDF bytes. */
  media?: TurnMediaReference[];
  /** Explicit notes/folders and captured pages selected for this accepted question. */
  contextAttachments?: TurnContextAttachments;
  /** Resolved cited-note paths; moves update these without rewriting the answer. */
  citationTargets?: CitationTarget[];
  /**
   * Display-only record of the tool calls behind an assistant turn (agent mode).
   * Used to re-render tool chips on conversation replay; never sent to the model.
   */
  toolTrace?: ToolTraceEntry[];
  /** Set when the model declined this turn: the exchange stays visible and later requests leave it out. */
  refusal?: RefusalDetails;
}

/** One tool call as shown in the chat UI (not the wire format). */
export interface ToolTraceEntry {
  name: string;
  /** Compact one-line rendering of the arguments (e.g. the search query). */
  argsSummary: string;
  /** Truncated result text for the expandable chip. */
  resultPreview: string;
  ok: boolean;
}

export interface ContextToggles {
  activeNote: boolean;
  selection: boolean;
  linkedNotes: boolean;
  searchVault: boolean;
}

export type AuthMode = "apiKey" | "oauthToken" | "environment";

/** Where the "Open" button on an artifact sends it. "obsidian" = in-app fullscreen. */
export type ArtifactOpenTarget = "obsidian" | "default" | "chrome" | "safari" | "brave" | "firefox";

export interface ClipperVerificationMetadata {
  fingerprint: string;
  state: "waiting" | "verified" | "template-out-of-date" | "needs-attention" | "wrong-destination";
  startedAt: number;
  verifiedAt?: number;
  path?: string;
  mismatches: Array<{ field: string; expected: string; observed: string }>;
}

/** One external MCP server the in-chat agent may consume (roadmap: two-way MCP hub). */
export interface McpServerConfig {
  name: string;
  enabled: boolean;
  transport: "http" | "stdio";
  /** HTTP transport: the server's streamable-HTTP endpoint. */
  url: string;
  /** Optional non-secret SecretStorage key holding a bearer token for HTTP servers. */
  authSecretId?: string;
  /** stdio transport (desktop only): command + space-separated args. */
  command: string;
  args: string;
}

export interface PluginSettings {
  apiKey: string;
  /** How to authenticate to Anthropic: API key (default), long-term OAuth token, or the environment. */
  authMode: AuthMode;
  /** Long-term OAuth token from `claude setup-token` (sk-ant-oat…). Used when authMode is "oauthToken". */
  oauthToken: string;
  /** Override base URL for the Anthropic API (e.g. a gateway). Empty = api.anthropic.com. */
  baseUrl: string;
  /** The chosen Claude API model id; empty until the user picks one. */
  model: string;
  customModel: string;
  /** Price catalog behind the session cost; empty turns price lookups off. */
  priceCatalogUrl: string;
  maxTokens: number;
  systemPrompt: string;
  /** Where the artifact "Open" button sends a rendered artifact. */
  artifactOpenTarget: ArtifactOpenTarget;
  artifactFolder: string;
  chatFolder: string;
  /** Folder for generated plan notes (artifact + build-task checklist, type: plan). */
  planFolder: string;
  /** Folder holding user-defined prompt templates (one markdown note per slash command). */
  templatesFolder: string;
  context: ContextToggles;
  /** Max characters of vault context to attach to a request. */
  contextCharBudget: number;
  /** How many linked / search-matched notes to include. */
  maxContextNotes: number;
  /** Chat message font size (px). Independent of Obsidian's editor font. */
  chatFontSize: number;
  /** Max chat conversations to retain in history (oldest pruned). 0 = unlimited. */
  maxConversations: number;

  // ----- local models (Ollama) -----
  /** Base URL of the local Ollama server. */
  ollamaHost: string;
  /** Local model for chat when the chat backend is "local". */
  ollamaModel: string;
  /** Local model for utility tasks; empty = use ollamaModel. */
  ollamaUtilityModel: string;
  /** Route cheap "utility" work (summarize/tag/ingest) to this backend. */
  utilityBackend: "claude" | "ollama" | "custom";
  /** Utility model on the Claude backend; empty = the chat model. */
  utilityModel: string;
  /** Whole-inbox enrichment and folder tagging go to the utility provider as one batch when it offers batches. */
  utilityBatchRuns: boolean;
  /** Model that judges uncertain tag merges: the utility model, or a separate local model. */
  classifierBackend: "utility" | "ollama" | "custom";
  /** Classifier model id; empty = the backend's configured model. Ignored for "utility". */
  classifierModel: string;
  /** Chat backend: always Claude, always local, auto (Claude with local
   *  fallback), custom (an OpenAI-compatible endpoint), or the user's
   *  Claude Code / Codex / OpenCode / Antigravity CLI sign-in or an Agent
   *  Client Protocol agent (desktop only). */
  chatBackend: "claude" | "local" | "auto" | "custom" | "device" | "claude-cli" | "codex-cli" | "opencode-cli" | "agy-cli" | "acp-cli";
  /** Pinned on-device GPU model. Assets are cached separately on each device. */
  deviceChatModel: string;
  /** The chosen Claude Code model selector. */
  claudeCodeModel: string;
  /** Codex CLI model id passed as `-m`; empty lets the CLI pick its own default. */
  codexModel: string;
  /** OpenCode CLI model id passed as `-m` (`provider/model`); empty lets the CLI pick its own default. */
  opencodeModel: string;
  /** Antigravity CLI model id passed as `--model`; empty lets the CLI pick its own default. */
  agyModel: string;
  /** Command line that starts the Agent Client Protocol agent; empty = none configured. */
  acpCommand: string;
  /** Model id the ACP agent reported; empty keeps the agent's own default. */
  acpModel: string;
  /** Model behind every explicit research action. */
  researchModel: ResearchModel;

  // ----- OpenAI-compatible endpoint (LM Studio, mlx-lm, vLLM, …) -----
  /** Base URL, with or without the /v1 suffix (e.g. http://localhost:1234). */
  openaiCompatHost: string;
  /** Model id the server exposes. */
  openaiCompatModel: string;
  /** Optional bearer key (most local servers accept anything or nothing). */
  openaiCompatKey: string;
  /** Embedding model id on the custom endpoint (engine "custom"). */
  openaiCompatEmbeddingModel: string;

  // ----- scholarly discovery -----
  /** Enable explicit, user-triggered scholarly discovery network requests. */
  discoveryEnabled: boolean;
  /** Optional contact address sent to OpenAlex. */
  openAlexContactEmail: string;
  /** Zotero user id for resolving zotero_key imports (empty disables Zotero resolution). */
  zoteroUserId: string;
  /** Zotero Web API key; required for private libraries, optional for public ones. */
  zoteroApiKey: string;

  // ----- semantic search (local embeddings) -----
  /** Build a local vector index so the vault is searchable by meaning. */
  semanticEnabled: boolean;
  /** Ollama embedding model; empty until one is chosen. Local + private. */
  embeddingModel: string;
  /** Which engine computes embeddings: the bundled in-webview model, Ollama,
   *  or the custom OpenAI-compatible endpoint. */
  embeddingEngine: "builtin" | "ollama" | "custom";
  /** Selected built-in embedding model (catalog id from transformers/model). */
  builtinEmbeddingModel: string;
  /** Set once the built-in embedding-model download prompt has been shown. */
  semanticModelPrompted: boolean;
  /** Also extract and index text from vault PDFs (page locators preserved). */
  semanticIndexPdfs: boolean;

  // ----- indexing -----
  /** Auto-add tags + summary frontmatter when saving artifacts/chats. */
  autoTagOnSave: boolean;
  /** Tags every saved artifact gets, for reliable indexing. */
  artifactBaseTags: string[];
  /** Tags every saved chat gets. */
  chatBaseTags: string[];

  // ----- agent mode (vault tools in chat) -----
  /** Offer read-only vault tools to Claude in chat, so it can search/read on its own. */
  agentModeEnabled: boolean;
  /** Also offer write tools (create/append/update/move). Each write asks for confirmation. */
  agentAllowWrites: boolean;
  /** Review proposed edits inline in the editor when the note is open. */
  inlineDiffEnabled: boolean;
  /** Floating "Rewrite with Claude" action over a selection (desktop). */
  selectionActionEnabled: boolean;
  /** Max stream→tools→stream iterations per turn. */
  agentMaxIterations: number;
  /** When a turn hits the iteration cap, continue it automatically (bounded chain). */
  agentAutoContinue: boolean;
  /** Ask the Anthropic API for short notes between the tool calls of an agent turn. */
  agentProgressNotes: boolean;
  /** Run prompt-template notes that carry a schedule or on_note trigger while Obsidian is open. */
  standingOrdersEnabled: boolean;
  /** Show a Notice + status-bar item when a turn finishes while its chat view is closed. */
  notifyOnTurnComplete: boolean;
  /** Offer the web_search agent tool (explicit calls only). */
  webSearchEnabled: boolean;
  /** Engine behind web_search: keyless DuckDuckGo HTML or the keyed Brave API. */
  webSearchEngine: "duckduckgo" | "brave";
  /** Brave Search API key (only when webSearchEngine is "brave"). */
  braveSearchApiKey: string;
  /** Offer the web_fetch agent tool (reads one public page per explicit call). */
  webFetchEnabled: boolean;
  /** On the Anthropic API, the provider runs whichever of the two web tools above are on, in chat and in standing orders. */
  serverWebTools: boolean;

  // ----- MCP bridge (vault-as-MCP-server) -----
  /** Run a local MCP server exposing vault tools to Claude Code / Desktop. */
  mcpEnabled: boolean;
  /** Port for the local MCP server (loopback only). */
  mcpPort: number;
  /** Bearer token required by MCP clients. */
  mcpToken: string;
  /** Allow MCP clients to create/append notes (read is always allowed). */
  mcpAllowWrites: boolean;
  /** Let agents (bridge and chat) append facts to the "What Claude Knows" note. */
  memoryRecordEnabled: boolean;
  /** Default folder for notes created via MCP. */
  mcpWriteFolder: string;
  /** External MCP servers the agent can use (each call asks for confirmation). */
  mcpClientServers: McpServerConfig[];

  // ----- cloud dispatch (Claude Code Routines API) -----
  /** Enable the "Send to cloud Claude session" command (fires a pre-created routine). */
  cloudDispatchEnabled: boolean;
  /** The routine's full "fire" endpoint, copied from the Claude Code web UI. */
  cloudRoutineFireUrl: string;
  /** Per-routine bearer token (sk-ant-oat…), scoped to firing this one routine. */
  cloudRoutineToken: string;

  // ----- cloud replies (read cloud-session output from the vault repo) -----
  /** "owner/name" of the vault's GitHub repo to pull replies from. */
  cloudReplyRepo: string;
  /** Branch the cloud session writes replies to. */
  cloudReplyBranch: string;
  /** Folder in the repo where reply notes are written. */
  cloudReplyFolder: string;
  /** GitHub token with Contents:read, to fetch replies over HTTPS. */
  cloudReplyToken: string;

  // ----- publishing (secret GitHub Gists) -----
  /** GitHub token with account permission Gists: read and write. */
  publishGithubToken: string;
  /** Test-only override of the GitHub API base; empty uses api.github.com. */
  publishApiBase: string;

  // ----- episodic memory (capture agent sessions into the vault) -----
  /** Master switch for the session-memory feature (commands + view). */
  memoryEnabled: boolean;
  /** Agent hosts whose sessions are listed for import; the others are never read. */
  memorySessionHosts: Partial<Record<HostRecord["id"], boolean>>;
  /** Folder where session digest notes are written. */
  memoryFolder: string;
  /** Default state of the "ingest on save" checkbox in the chat view. */
  memoryIngestOnSave: boolean;
  /** Tags every session digest note gets. */
  memoryBaseTags: string[];
  /** After each capture, merge recent digests into the "What Claude Knows" note. */
  memoryAutoConsolidate: boolean;

  /** Tidy applies every proposed change without the review step; the step picker can turn it off for one run. */
  tidyAutoApply: boolean;

  // ----- source capture (typed clip enrichment) -----
  /** Master switch: watch the inbox and enrich new clips/files into typed notes. */
  sourceCaptureEnabled: boolean;
  /** Auto-enrich files as they appear in the inbox folder (vs. manual command only). */
  sourceEnrichOnCreate: boolean;
  /** Allow source enrichment to contact YouTube for missing transcripts. */
  sourceFetchYoutubeCaptions: boolean;
  /** Append one line per enrichment phase to a diagnostics log, to find where a crash happened. */
  enrichmentDiagnostics: boolean;
  /** One-time consent for auto-enriching inbox files with the utility model ("ask" until the user chooses). */
  sourceCaptureConsent: "ask" | "allow" | "deny";
  /** Folder the Web Clipper writes to and Companion watches. */
  sourceInboxFolder: string;
  /** Base folder organized clippings move into (per-domain subfolders inside). */
  clipOrganizedFolder: string;
  /** Organize moves and Inbox link suggestions apply without the review step. */
  enrichAutoApply: boolean;
  /** Tags every enriched source note gets. */
  sourceBaseTags: string[];
  /** Per-type schema overrides, keyed by source type. */
  sourceSchemaOverrides: Record<string, { version?: number; fields?: unknown[] }>;
  /** Fingerprint of the schemas/inbox/tags at the last clipper-template export
   *  ("" = never exported). Drift means the user's clipper templates are stale. */
  clipperTemplateFingerprint: string;
  /** Small first-clip proof state only; never stores note bodies or provider data. */
  clipperVerification: Partial<Record<"article" | "video" | "dataset", ClipperVerificationMetadata>>;

  // ----- vault ontology (typed notes & relations) -----
  /** Master switch: seed/validate typed frontmatter and relations. */
  ontologyEnabled: boolean;
  /** Folder holding the schema notes (one note per type). */
  ontologyFolder: string;
  /** Set once the ontology seed prompt has been shown (don't nag again). */
  ontologySeedPrompted: boolean;
  /** One-time desktop-integrations offer already shown. */
  desktopIntegrationsOffered: boolean;

  // ----- setup wizard & settings diet -----
  /** Set once the first-run setup wizard has been finished or dismissed. */
  setupWizardDone: boolean;
  /** "Show advanced settings" toggle in the settings tab. */
  settingsShowAdvanced: boolean;
}

export const DEFAULT_SETTINGS: PluginSettings = {
  apiKey: "",
  authMode: "apiKey",
  oauthToken: "",
  baseUrl: "",
  model: "",
  customModel: "",
  priceCatalogUrl: MODELS_DEV_URL,
  maxTokens: 20000,
  systemPrompt:
    "You are Claude, working inside the user's Obsidian vault. Be concise and precise. " +
    "Answer ordinary questions and short requests in normal Markdown. Only when the user asks for a " +
    "deliverable that benefits from visual structure (a plan, audit, report, dashboard, comparison, or diagram) " +
    "produce a single self-contained ```claude-html artifact using the provided design system and the template that fits the request.",
  artifactOpenTarget: "obsidian",
  artifactFolder: "Claude/Artifacts",
  chatFolder: "Claude/Chats",
  planFolder: "Claude/Plans",
  templatesFolder: "Claude/Templates",
  context: {
    activeNote: true,
    selection: true,
    linkedNotes: false,
    searchVault: false,
  },
  contextCharBudget: 24000,
  maxContextNotes: 6,
  chatFontSize: 14,
  maxConversations: 200,

  deviceChatModel: DEFAULT_DEVICE_MODEL,
  ollamaHost: "http://localhost:11434",
  ollamaModel: "",
  ollamaUtilityModel: "",
  utilityBackend: "claude",
  utilityModel: "",
  utilityBatchRuns: false,
  classifierBackend: "utility",
  classifierModel: "",
  chatBackend: "claude",
  claudeCodeModel: "",
  codexModel: "",
  opencodeModel: "",
  agyModel: "",
  acpCommand: "",
  acpModel: "",
  researchModel: "chat",

  openaiCompatHost: "",
  openaiCompatModel: "",
  openaiCompatKey: "",
  openaiCompatEmbeddingModel: "",

  discoveryEnabled: true,
  openAlexContactEmail: "",
  zoteroUserId: "",
  zoteroApiKey: "",

  semanticEnabled: true,
  embeddingModel: "",
  embeddingEngine: "builtin",
  builtinEmbeddingModel: "builtin:snowflake-arctic-embed-xs",
  /** Set once the built-in embedding-model download prompt has been shown. */
  semanticModelPrompted: false,
  semanticIndexPdfs: true,

  autoTagOnSave: true,
  artifactBaseTags: ["claude", "artifact"],
  chatBaseTags: ["claude", "chat"],

  agentModeEnabled: true,
  // On by default so chat can actually act on the vault (create/edit notes,
  // canvases, bases) — not just narrate it. Every write still asks for
  // confirmation before it touches the vault, so this is safe; the in-chat
  // "Act on vault" toggle flips it per session.
  agentAllowWrites: true,
  inlineDiffEnabled: true,
  selectionActionEnabled: true,
  agentMaxIterations: 10,
  agentAutoContinue: false,
  agentProgressNotes: false,
  standingOrdersEnabled: true,
  notifyOnTurnComplete: true,
  webSearchEnabled: false,
  webSearchEngine: "duckduckgo",
  braveSearchApiKey: "",
  webFetchEnabled: false,
  serverWebTools: false,

  mcpEnabled: false,
  mcpPort: 22360,
  mcpToken: "",
  mcpAllowWrites: false,
  memoryRecordEnabled: true,
  mcpWriteFolder: "Claude/Inbox",
  mcpClientServers: [],

  cloudDispatchEnabled: false,
  cloudRoutineFireUrl: "",
  cloudRoutineToken: "",

  cloudReplyRepo: "",
  cloudReplyBranch: "main",
  cloudReplyFolder: "Claude/Replies",
  cloudReplyToken: "",

  publishGithubToken: "",
  publishApiBase: "",

  memoryEnabled: true,
  memorySessionHosts: { "claude-code": true, codex: false, opencode: false },
  memoryFolder: "Claude/Sessions",
  memoryIngestOnSave: false,
  memoryBaseTags: ["claude", "session"],
  memoryAutoConsolidate: false,

  tidyAutoApply: false,

  sourceCaptureEnabled: true,
  sourceEnrichOnCreate: true,
  sourceFetchYoutubeCaptions: false,
  enrichmentDiagnostics: false,
  sourceCaptureConsent: "ask",
  sourceInboxFolder: "Clippings",
  clipOrganizedFolder: "Library",
  enrichAutoApply: false,
  sourceBaseTags: ["source"],
  sourceSchemaOverrides: {},
  clipperTemplateFingerprint: "",
  clipperVerification: {},

  ontologyEnabled: true,
  ontologyFolder: "Ontology",
  ontologySeedPrompted: false,
  desktopIntegrationsOffered: false,

  setupWizardDone: false,
  settingsShowAdvanced: false,
};

/** Why a model declined a request; either field is null when the provider names none. */
export interface RefusalDetails {
  category: string | null;
  explanation: string | null;
}

/** Streaming callbacks for a single Claude request. */
export interface StreamHandlers {
  onText: (delta: string) => void;
  onDone?: (full: string) => void;
  onError?: (err: Error) => void;
  /** Token usage reported by the provider (Anthropic only). */
  onUsage?: (usage: import("./usage/tokens").ReportedUsage) => void;
  /** Incremental extended-thinking text (Anthropic, when thinking is on). */
  onThinking?: (delta: string) => void;
  /** A short note on what an agent turn is doing, written between tool calls (requested with `thinkingDisplay: "updates"`). */
  onProgress?: (note: string) => void;
  /** A completed `tool_use` block streamed by the model (agent mode, Anthropic only). */
  onToolUse?: (block: import("./providers/types").ToolUseBlock) => void;
  /** A tool the provider runs itself started, or finished when `result` is set. */
  onServerTool?: (step: import("./providers/types").ServerToolStep) => void;
  /** The finished message, once a stream has ended and before `onDone`; a buffered reply has none. */
  onMessage?: (message: import("./providers/types").AssistantMessage) => void;
  /** Called when generation stopped at the output-token limit (response truncated). */
  onTruncated?: () => void;
  /** The model declined the request. Called before `onDone`; text already streamed stays valid. */
  onRefusal?: (details: RefusalDetails) => void;
  /** Final stop reason when the stream ends (e.g. "end_turn", "tool_use"). */
  onStopReason?: (reason: string) => void;
}
