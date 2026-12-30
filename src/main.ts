import { CompanionNotice as Notice } from "./notice";
import { ConnectionController } from "./providers/connection";
import { NativeCaptureProfile } from "./sources/nativeCaptureProfile";
import { registerDeviceGpuCheck } from "./device/controller";
import { DeviceChatClient } from "./device/client";
import { DeviceProvider } from "./providers/device";
import { createEmbedWorker } from "./semantic/transformers/workerSource";
import { FileSystemAdapter, htmlToMarkdown, MarkdownView, parseYaml, Platform, Plugin, requestUrl, WorkspaceLeaf } from "obsidian";
import { ChatView, CHAT_VIEW_TYPE } from "./view/ChatView";
import { MemoryView, MEMORY_VIEW_TYPE } from "./view/MemoryView";
import { InboxView, INBOX_VIEW_TYPE } from "./view/InboxView";
import { SystemView, SYSTEM_VIEW_TYPE } from "./view/SystemView";
import { buildBatchRuns } from "./composition/batches";
import { buildChat, type ChatCluster } from "./composition/chat";
import { buildCommandActions } from "./composition/commands";
import { buildModelCatalogs, buildModelPrices } from "./composition/models";
import type { ModelCatalogs } from "./models/catalog";
import type { PriceCatalog } from "./models/prices";
import {
  buildCliChat,
  buildClipperSetup,
  buildDesktopIntegrations,
  buildEditorArtifactFeature,
  buildLivingSources,
  buildNoteFlows,
  buildOnboarding,
  buildOrders,
  buildPublishing,
  buildResearch,
  buildShell,
  buildUtilityRouting,
  buildWorkspaceViews,
} from "./composition/features";
import { buildClippings, buildEnrichment, buildMemory, buildSemantic } from "./composition/knowledge";
import { buildBuildController, buildMcpBridge, buildOptimize } from "./composition/runtime";
import { buildSystemDeps } from "./composition/system";
import { registerVaultListeners, registerWorkspaceTracking } from "./composition/vaultEvents";
import { vaultToolOptions } from "./composition/vaultTools";
import { RelatedView, RELATED_VIEW_TYPE } from "./view/RelatedView";
import { ResearchView, ResearchWorkbenchRedirect, RESEARCH_DESK_VIEW_TYPE, RESEARCH_WORKBENCH_VIEW_TYPE } from "./view/ResearchView";
import { BuildView, BUILD_VIEW_TYPE } from "./view/BuildView";
import { SimilarBasesView, SIMILAR_BASES_VIEW_TYPE } from "./view/SimilarBasesView";
import { ensureVaultFolder, uniqueNotePath } from "./vault/vaultFiles";
import { listChatProjects } from "./projects/registry";
import { ProjectPicker } from "./projects/ProjectPicker";
import { projectSystemPrompt, projectNoteBody, type ChatProject } from "./projects/model";
import type { LivingSources } from "./living/feature";
import type { ChatTurnService } from "./chat/turnService";
import type { MemoryController } from "./memory/controller";
import type { McpBridgeController } from "./mcp/bridgeController";
import { ClaudeCompanionSettingTab } from "./settings";
import { companionCommands, type CommandActions } from "./commands/definitions";
import { ProviderRouter } from "./providers/router";
import type { UtilityRouting } from "./providers/utilityRouting";
import type { ClipperFeature } from "./sources/clipperFeature";
import type { Onboarding } from "./onboarding/onboarding";
import { DEFAULT_SETTINGS, type PluginSettings, type ArtifactOpenTarget } from "./types";
import { DESIGN_SYSTEM_PROMPT } from "./artifacts/designSystem";
import { AGENT_INSTRUCTION, PLAN_MODE_INSTRUCTION } from "./agent/prompt";
import { inlineDiffExtension } from "./editor/inlineDiffExtension";
import { selectionActionExtension } from "./editor/selectionAction";
import { inlinePromptExtension } from "./editor/inlinePrompt";
import type { EditorArtifactFeature } from "./editor/editorArtifactFeature";
import { ArtifactModal, openArtifactExternally } from "./artifacts/renderInline";
import { VaultTools } from "./mcp/vaultTools";
import { MEMORY_NOTE_BASENAME } from "./memory/consolidate";
import { ExternalMcpManager } from "./mcp/externalManager";
import { readMcpToken } from "./secrets/externalMcp";
import { externalAnthropicTools } from "./mcp/external";
import type { AnthropicToolDef } from "./providers/types";
import { parseTemplateNote, TEMPLATE_SCAFFOLD, type PromptTemplate } from "./templates/promptTemplates";
import type { OrdersController } from "./orders/controller";
import type { OrdersFeature } from "./orders/ordersFeature";
import type { PublishFeature } from "./publish/publishFeature";
import type { ResearchFeature } from "./research/researchFeature";
import type { DesktopFeature } from "./integrations/desktopFeature";
import type { ClippingsController } from "./sources/clippings";
import { stripFrontmatter } from "./markdown/frontmatter";
import type { BridgeSetupInput } from "./integrations/desktopRuntime";
import type { ConnectionVault } from "./integrations/desktopExtension";
import type { AgentTurnRunner } from "./agent/loop";
import type { CliChatFeature, CliTurnRunnerOptions } from "./cli/chatFeature";
import type { CliRuntime } from "./cli/runtime";
import { CliProvider } from "./providers/cliProvider";
import { acpBackendFor } from "./cli/backends/acp";
import { isRecord } from "./records";
import { agyBackend } from "./cli/backends/agy";
import { claudeBackend } from "./cli/backends/claude";
import { codexBackend } from "./cli/backends/codex";
import { opencodeBackend } from "./cli/backends/opencode";
import { type BuildRun } from "./build/run";
import type { BuildController } from "./build/controller";
import type { PublishController } from "./publish/controller";
import type { OptimizeFeature } from "./optimize/feature";
import { normalizeOptimizeState, type OptimizeState } from "./optimize/state";
import { loadedOntology } from "./optimize/vaultGlue";
import type { SemanticController } from "./semantic/controller";
import { resolveSettings } from "./settingsLoad";
import { createSecretStore, hydrate, stripVerifiedSecrets, syncSecrets, type SecretField, type SecretStore } from "./secrets/store";
import { movedNotice, moveToStore } from "./secrets/fileHeld";
import {
  type Conversation,
  type ConversationState,
  emptyState,
  fromPersisted,
} from "./conversations/store";
import { ConversationsController } from "./conversations/controller";
import type { SessionActions } from "./conversations/sessionActions";
import { normalizePath, TFile, type Editor } from "obsidian";
import type { SourceEnrichmentController } from "./sources/controller";
import { OntologyRegistry } from "./ontology/registry";
import { captureWebSource } from "./research/webCapture";
import { requestUrlCaptureIo } from "./web/requestFetch";
import type { WebCapture } from "./context/webCapture";
import { releaseKeywordIndex } from "./context/hybridSearch";
import { ActivityStore } from "./activity/store";
import { EnrichDiagnostics } from "./sources/enrichDiagnostics";
import type { DesktopIntegrationRuntime } from "./integrations/desktopCoordinator";
import type { NoteFlows } from "./enrich/noteFlows";
import type { BatchRuns } from "./providers/batchRuns";
import type { WorkspaceViews } from "./view/workspaceViews";
import type { CompanionShell } from "./view/companionShell";
import type { DesktopPlatform } from "./integrations/desktop";

/** Shape of this plugin's persisted data.json (settings + chat history). */
interface PersistedData {
  settings?: Partial<PluginSettings>;
  conversations?: Conversation[];
  activeConversationId?: string | null;
  buildRuns?: BuildRun[];
  activeBuildRunId?: string | null;
  standingOrders?: unknown;
  orderEditQueue?: unknown;
  published?: unknown;
  optimize?: unknown;
  utilityBatches?: unknown;
}

const ACP_AGENT_STORAGE_KEY = "claude-companion-acp-agent";

export default class ClaudeCompanionPlugin extends Plugin {
  override settings: PluginSettings = DEFAULT_SETTINGS;
  private _activity?: ActivityStore;
  get activity(): ActivityStore { return this._activity ??= new ActivityStore(); }
  private _enrichDiagnostics?: EnrichDiagnostics;
  /** Opt-in phase log for batch enrichment; lazy getter so partial test harnesses (no onload) never touch it unless enabled. */
  get enrichDiagnostics(): EnrichDiagnostics {
    return this._enrichDiagnostics ??= new EnrichDiagnostics(
      {
        append: async (path, text) => {
          const dir = path.slice(0, path.lastIndexOf("/"));
          if (dir && !(await this.app.vault.adapter.exists(dir))) await this.app.vault.adapter.mkdir(dir);
          await this.app.vault.adapter.append(path, text);
        },
        now: () => Date.now(),
        isMobile: Platform.isMobile,
        path: "Claude/enrichment-diagnostics.log",
      },
      () => this.settings.enrichmentDiagnostics,
    );
  }
  private convState: ConversationState = emptyState();
  private _clippings?: ClippingsController;
  private _chat?: ChatCluster;
  private chat(): ChatCluster {
    return this._chat ??= buildChat(this, {
      state: { get: () => this.convState, set: (next) => { this.convState = next; } },
      onUnattachedTurnDone: (conversationId, title) => this.showTurnCompleteStatusBar(conversationId, title),
    });
  }
  conversations(): ConversationsController { return this.chat().conversations(); }
  sessionActions(): SessionActions { return this.chat().sessionActions(); }
  private turnCompleteStatusBarEl: HTMLElement | null = null;
  /** Owns in-flight chat turns independent of any ChatView instance (P5). */
  turnService(): ChatTurnService { return this.chat().turnService(); }

  /** Desktop status-bar item pointing at a turn that finished unattended; clears itself once clicked. */
  private showTurnCompleteStatusBar(conversationId: string, title: string): void {
    if (Platform.isMobile) return;
    this.turnCompleteStatusBarEl?.remove();
    const el = this.addStatusBarItem();
    el.addClass("cc-turn-complete-status");
    el.setAttr("role", "status");
    const action = el.createEl("button", {
      cls: "cc-turn-complete-action",
      text: `Reply ready: ${title}`,
      attr: { type: "button", title },
    });
    action.addEventListener("click", () => {
      el.remove();
      if (this.turnCompleteStatusBarEl === el) this.turnCompleteStatusBarEl = null;
      void this.openConversationFromNotice(conversationId);
    });
    this.turnCompleteStatusBarEl = el;
  }

  private async openConversationFromNotice(conversationId: string): Promise<void> {
    const conversation = await this.conversations().setActive(conversationId);
    if (!conversation) return;
    const existing = this.chatLeafFor(conversationId);
    if (existing) {
      await this.app.workspace.revealLeaf(existing);
      return;
    }
    const view = await this.views().activateView();
    if (view) view.loadConversation(conversation);
  }

  /** A Chat leaf already showing `conversationId`, if one is open. */
  chatLeafFor(conversationId: string): WorkspaceLeaf | null {
    for (const leaf of this.app.workspace.getLeavesOfType(CHAT_VIEW_TYPE)) {
      if (leaf.view instanceof ChatView && leaf.view.getState().conversationId === conversationId) return leaf;
    }
    return null;
  }

  private _build: BuildController | null = null;
  private build(): BuildController {
    return (this._build ??= buildBuildController(this, { desktopRuntimeLoader: () => this._desktopRuntimeLoader() }));
  }
  /** data.json contains several domains; serialize snapshots so an older write cannot land last. */
  private persistChain: Promise<void> = Promise.resolve();
  /** Credentials live here, not in data.json. Lazy so tests can construct the plugin. */
  private _secrets: SecretStore | null = null;
  /** Set by the last persist: credentials the store refused, still in data.json. */
  private unverifiedSecrets: SecretField[] = [];
  private _router: ProviderRouter | null = null;
  /** Owns the sign-in probe across router rebuilds (settings saves null the router) — one per CLI backend. */
  private _cliProvider: CliProvider | null = null;
  private _codexProvider: CliProvider | null = null;
  private _opencodeProvider: CliProvider | null = null;
  private _agyProvider: CliProvider | null = null;
  private _acpProvider: CliProvider | null = null;
  private acpAgent: { command: string; sessionScope: string } | null = null;
  private _cliRuntime: CliRuntime | null | undefined;
  private _cliChat?: CliChatFeature;
  private cliChat(): CliChatFeature {
    return (this._cliChat ??= buildCliChat(this, {
      runtimeOverride: {
        get: () => this._cliRuntime,
        set: (next) => { this._cliRuntime = next; },
      },
    }));
  }
  private _desktopRuntimeLoader: () => Promise<{
    createNodeDesktopRuntime(platform: DesktopPlatform, homeDir: string, env: Record<string, string | undefined>, bridge?: BridgeSetupInput, vault?: ConnectionVault): Promise<DesktopIntegrationRuntime>;
    createNodeManagedProcessPort(): import("./build/desktopExecutor").ManagedProcessPort;
  }> = () => import("./integrations/desktopRuntime");
  private _externalMcp: ExternalMcpManager | null = null;
  private _mcpServersSnapshot = "[]";
  /** Chat-scoped vault tools (agent mode) — separate instance and write gate from the MCP bridge. */
  private agentVaultTools: VaultTools | null = null;
  private mcpLifecycleGeneration = 0;
  private mcpLifecycleEnded = false;
  private _mcpBridge: McpBridgeController | null = null;
  memoryNotePath(): string {
    return normalizePath(`${this.settings.memoryFolder}/${MEMORY_NOTE_BASENAME}.md`);
  }
  private mcpBridge(): McpBridgeController {
    return (this._mcpBridge ??= buildMcpBridge(this, {
      isLifecycleEnded: () => this.mcpLifecycleEnded,
      lifecycleGeneration: () => this.mcpLifecycleGeneration ?? 0,
    }));
  }
  private _semantic: SemanticController | null = null;
  semantic(): SemanticController {
    return (this._semantic ??= buildSemantic(this));
  }
  private _enrichment: SourceEnrichmentController | null = null;
  enrichment(): SourceEnrichmentController {
    return (this._enrichment ??= buildEnrichment(this));
  }
  private _memory: MemoryController | null = null;
  memory(): MemoryController {
    return (this._memory ??= buildMemory(this));
  }
  private _utilityRouting?: UtilityRouting;
  /** Runtime utility selection, mobile fallback consent, and the unload lifecycle for utility work. */
  utilityRouting(): UtilityRouting {
    return (this._utilityRouting ??= buildUtilityRouting(this));
  }
  private _clipperSetup?: ClipperFeature;
  /** Web Clipper template export, setup modal, and clip verification. */
  clipperSetup(): ClipperFeature {
    return (this._clipperSetup ??= buildClipperSetup(this));
  }
  private _modelCatalogs?: ModelCatalogs;
  /** The model catalog of each backend: picker choices, and the limits and request fields the provider reported for each model. */
  modelCatalogs(): ModelCatalogs {
    return (this._modelCatalogs ??= buildModelCatalogs(this));
  }
  private _modelPrices?: PriceCatalog;
  /** Prices behind the session cost estimate. */
  modelPrices(): PriceCatalog {
    return (this._modelPrices ??= buildModelPrices(this));
  }
  private _connection?: ConnectionController;
  connection(): ConnectionController {
    return (this._connection ??= new ConnectionController({
      settings: () => this.settings,
      store: this.secrets(),
      save: () => this.saveSettings(),
      test: (candidate) => {
        const backend = candidate.chatBackend;
        if (backend === "claude-cli") return this.router().claudeCli.test();
        if (backend === "codex-cli") return this.router().codexCli.test();
        if (backend === "opencode-cli") return this.router().opencodeCli.test();
        if (backend === "agy-cli") return this.router().agyCli.test();
        if (backend === "acp-cli") return this.router().acpCli.test();
        return new ProviderRouter(candidate).resolve("chat").provider.test();
      },
    }));
  }
  private _onboarding?: Onboarding;
  /** Optional feature setup and ontology seeding. */
  onboarding(): Onboarding {
    return (this._onboarding ??= buildOnboarding(this));
  }
  private _noteFlows?: NoteFlows;
  /** Link suggestions, "Tidy with Claude", and frontmatter suggestions. */
  noteFlows(): NoteFlows {
    return (this._noteFlows ??= buildNoteFlows(this));
  }
  private _batchRuns?: BatchRuns;
  /** Utility work submitted in batches, and the persisted ids its results are collected with. */
  batchRuns(): BatchRuns {
    return (this._batchRuns ??= buildBatchRuns(this));
  }
  private _views?: WorkspaceViews;
  /** Workspace leaves, the active-note card, workflows, and the Source inbox badge. */
  views(): WorkspaceViews {
    return (this._views ??= buildWorkspaceViews(this));
  }
  private _shell?: CompanionShell;
  /** Quick options, settings openers, and activity recovery shared by every view. */
  shell(): CompanionShell {
    return (this._shell ??= buildShell(this));
  }
  private _research?: ResearchFeature;
  /** Research Desk, scholarly discovery, and the plan-to-build handoff. */
  research(): ResearchFeature {
    return (this._research ??= buildResearch(this, { build: () => this.build() }));
  }
  private _desktopIntegrations?: DesktopFeature;
  /** Desktop integrations modal and the read-only bridge it prepares. */
  desktopIntegrations(): DesktopFeature {
    return (this._desktopIntegrations ??= buildDesktopIntegrations(this, {
      resolvedMcpToken: () => this.resolvedMcpToken(),
      runtimeLoader: () => this._desktopRuntimeLoader(),
    }));
  }
  private _orders?: OrdersFeature;
  /** Standing orders, their queued edits, and the persisted state behind both. */
  orders(): OrdersFeature {
    return (this._orders ??= buildOrders(this, { closeCliSession: (conversationId) => this._cliChat?.close(conversationId) ?? Promise.resolve() }));
  }
  private _publishing?: PublishFeature;
  /** Gist publishing, the published-note registry, and cloud session dispatch. */
  publishing(): PublishFeature {
    return (this._publishing ??= buildPublishing(this));
  }
  private _living?: LivingSources;
  /** Living views bound to typed source notes. */
  livingSources(): LivingSources {
    return (this._living ??= buildLivingSources(this));
  }
  private optimizeState: OptimizeState = { dismissed: [], verdicts: {} };
  private _optimize?: OptimizeFeature;
  /** Lazily-built ontology registry; null while the feature is disabled. */
  private _ontology: OntologyRegistry | null = null;
  /** Teardown callbacks registered by extracted controllers; run in reverse order on unload. */
  private disposables?: Array<() => void>;
  /** Listeners notified after every successful saveSettings() (per-domain reactions). */
  private settingsListeners?: Set<() => void>;

  /** Register a teardown callback run by onunload (reverse registration order). */
  registerDisposable(dispose: () => void): void {
    (this.disposables ??= []).push(dispose);
  }

  /** Subscribe to successful settings saves. Returns an unsubscribe function. */
  onSettingsChanged(listener: () => void): () => void {
    const listeners = (this.settingsListeners ??= new Set());
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  override async onload(): Promise<void> {
    this.mcpLifecycleGeneration = (this.mcpLifecycleGeneration ?? 0) + 1;
    this.mcpLifecycleEnded = false;
    this.utilityRouting().start();
    this._enrichment?.resetLifecycle();
    await this.loadSettings();

    const nativeCapture = new NativeCaptureProfile(this.app.vault.adapter);
    const publishCaptureProfile = () => {
      void nativeCapture.publish(this.settings.sourceInboxFolder)
        .catch((error: unknown) => console.warn("Companion: native capture destination could not be saved", error));
    };
    this.register(this.onSettingsChanged(publishCaptureProfile));
    this.register(() => nativeCapture.dispose());
    this.register(() => releaseKeywordIndex(this.app));
    this.app.workspace.onLayoutReady(publishCaptureProfile);

    this.registerViews();

    this.registerArtifactBlocks();

    this.registerEditorExtension(inlineDiffExtension());
    this.registerEditorExtension(inlinePromptExtension());
    if (Platform.isDesktop) {
      this.registerEditorExtension(
        selectionActionExtension({
          enabled: () => this.settings.selectionActionEnabled,
          run: () => {
            const view = this.app.workspace.getActiveViewOfType(MarkdownView);
            if (view) void this.startInlineEdit(view.editor, view);
          },
        }),
      );
    }

    // One ribbon icon for the plugin itself. Workflows and session capture live
    // in the chat panel's header action bar, so they don't need ribbon entries.
    this.addRibbonIcon("sparkles", "Open Companion for Claude", () => void this.views().activateView());
    const inboxRibbon = this.addRibbonIcon("inbox", "Source inbox", () => void this.views().activateInboxView());
    this.views().setInboxRibbon(inboxRibbon);
    inboxRibbon.addClass("cc-inbox-ribbon");

    this.registerContextMenus();
    for (const command of companionCommands(this.commandActions())) this.addCommand(command);
    registerDeviceGpuCheck(this);
    this.addCommand({
      id: "set-chat-project",
      name: "Chat: choose project",
      callback: () => void (async () => {
        const view = await this.views().activateView();
        if (!view) return;
        const projects = await this.listChatProjects();
        if (projects.length === 0) {
          new Notice("No chat projects yet — create one with “Chat: new project note”.");
          return;
        }
        new ProjectPicker(this.app, projects, (project) => void view.applyChosenProject(project)).open();
      })(),
    });
    this.addCommand({
      id: "new-chat-project",
      name: "Chat: new project note",
      callback: () => void (async () => {
        const folder = "Claude/Projects";
        await ensureVaultFolder(this.app, folder);
        const activeFolder = this.app.workspace.getActiveFile()?.parent?.path ?? null;
        const path = await uniqueNotePath(this.app, folder, "New project", "md");
        const file = await this.app.vault.create(path, projectNoteBody(activeFolder));
        await this.app.workspace.getLeaf(true).openFile(file);
      })(),
    });

    this.addSettingTab(new ClaudeCompanionSettingTab(this.app, this));

    // Start the MCP bridge if enabled (deferred so it doesn't block load).
    this.app.workspace.onLayoutReady(() => {
      this.startAfterLayout();
    });

    this.registerNoteTracking();
  }

  /** Every view Companion contributes, with the dependencies each one needs. */
  private registerViews(): void {
    this.registerView(CHAT_VIEW_TYPE, (leaf: WorkspaceLeaf) => new ChatView(leaf, this));
    this.registerView(MEMORY_VIEW_TYPE, (leaf: WorkspaceLeaf) => new MemoryView(leaf, this));
    this.registerView(INBOX_VIEW_TYPE, (leaf: WorkspaceLeaf) => new InboxView(leaf, this));
    this.registerView(SYSTEM_VIEW_TYPE, (leaf: WorkspaceLeaf) => new SystemView(leaf, this, buildSystemDeps(this)));
    this.registerView(RELATED_VIEW_TYPE, (leaf: WorkspaceLeaf) => new RelatedView(leaf, this));
    this.registerView(BUILD_VIEW_TYPE, (leaf: WorkspaceLeaf) => new BuildView(leaf, this.build().viewDependencies()));
    this.registerView(RESEARCH_DESK_VIEW_TYPE, (leaf: WorkspaceLeaf) => this.research().createDeskView(leaf));
    this.registerView(RESEARCH_WORKBENCH_VIEW_TYPE, (leaf: WorkspaceLeaf) => new ResearchWorkbenchRedirect(leaf));
    this.registerBasesView(SIMILAR_BASES_VIEW_TYPE, {
      name: "Similar notes",
      icon: "sparkles",
      factory: (controller, containerEl) => new SimilarBasesView(controller, containerEl, {
        semanticEnabled: () => this.settings.semanticEnabled,
        related: (path, k, accept) => this.semantic().relatedForTools(path, k, accept),
      }),
      options: () => [{ type: "slider", key: "limit", displayName: "Results", min: 5, max: 50, step: 1, default: 20 }],
    });
  }

  private _editorArtifacts?: EditorArtifactFeature;
  editorArtifacts(): EditorArtifactFeature {
    return (this._editorArtifacts ??= buildEditorArtifactFeature(this));
  }

  /** Inline interactive artifacts, rendered from claude-html fences. */
  private registerArtifactBlocks(): void {
    this.editorArtifacts().registerArtifactBlocks((lang, handler) => {
      this.registerMarkdownCodeBlockProcessor(lang, handler);
    });
  }

  /**
   * Work deferred to layout-ready. Vault listeners register here so Obsidian's
   * initial scan does not fire create/modify for every note and stampede them.
   */
  private startAfterLayout(): void {
    const cliProbe = Platform.isMobile ? undefined : this.chatCliProvider().refresh().then(() => this.refreshViews());
    void this.syncMcpServer();
    this.research().syncPlanBuildActions();
    void this.onboarding().runFirstRun(cliProbe).then(() => this.semantic().catchUpIndex());
    // Schemas/inbox changed since the clipper templates were exported →
    // the clipper is clipping against a stale schema. Offer once per session.
    if (this.settings.sourceCaptureEnabled && this.clipperSetup().templatesStale()) {
      new Notice("Source schemas changed since your Web Clipper templates were exported — re-export from Settings → Source capture.", 9000);
    }

    registerVaultListeners(this, { build: () => this.build() });
    this.orders().start();
    void this.batchRuns().resume().catch((error: unknown) => console.warn("[companion] batch results could not be collected", error));
  }

  /** Keeps the plan Build action and the last-seen note in step with the workspace. */
  private registerNoteTracking(): void {
    registerWorkspaceTracking(this, { activeConversationId: () => this.convState.activeId });
  }

  /** Right-click entries that mirror commands, on a selection and in the file explorer. */
  private registerContextMenus(): void {
    this.editorArtifacts().registerContextMenus((ref) => this.registerEvent(ref));
  }

  /** Everything `companionCommands` needs, so the definitions stay free of the plugin. */
  private commandActionsCache?: CommandActions;

  commandActions(): CommandActions {
    return this.commandActionsCache ??= buildCommandActions(this);
  }

  /** Turn vault search on for the active chat tab and tell the user which engine answers. */
  async enableVaultSearch(): Promise<void> {
    const view = await this.views().activateView();
    if (!view) return;
    view.enableVaultSearchForChat();
    view.refreshModelLabel();
    const how = this.settings.semanticEnabled ? "semantic + keyword" : "keyword";
    new Notice(`Vault search on for this chat (${how}) — ask your question in the chat panel.`);
  }

  clippings(): ClippingsController {
    return (this._clippings ??= buildClippings(this));
  }

  /** Enrich, infer a folder per clip, review, and move the inbox clippings. */
  async organizeClippings(): Promise<void> {
    return this.clippings().organizeClippings();
  }

  /** Most recently focused markdown file — side views (Desk, Chat) steal active-leaf, so "active note" flows must remember it. */
  lastMarkdownFile: TFile | null = null;

  /**
   * Edit with Claude at the cursor: the inline prompt opens over the
   * selection (rewrite) or at the cursor (insert); writes only through review.
   */
  async startInlineEdit(editor: Editor, view: MarkdownView): Promise<void> {
    return this.editorArtifacts().startInlineEdit(editor, view);
  }

  /** Group a folder's clippings into research themes and write its Triage.md board. */
  private async triageClippings(folderOverride?: string): Promise<void> {
    return this.clippings().triage(folderOverride);
  }

  /** Command-palette entry: pick the folder first so moved/organized notes can be triaged too. */
  async triageClippingsWithPicker(): Promise<void> {
    return this.clippings().triageWithPicker();
  }

  override onunload(): void {
    this._connection?.dispose();
    this._batchRuns?.dispose();
    this._noteFlows?.dispose();
    this._deviceChat?.cancel();
    delete this._deviceChat;
    for (const dispose of [...(this.disposables ?? [])].reverse()) dispose();
    this.disposables = [];
    this.settingsListeners?.clear();
    void this.closeCliSessions();
    for (const cli of [this._cliProvider, this._codexProvider, this._opencodeProvider, this._agyProvider, this._acpProvider]) cli?.cancelAll();
    this._activity?.dispose();
    this.utilityRouting().end();
    this._enrichment?.destroy();
    this._clipperSetup?.dispose();
    this._research?.dispose();
    this._desktopIntegrations?.dispose();
    this._build?.destroy();
    this.mcpLifecycleEnded = true;
    this.mcpLifecycleGeneration = (this.mcpLifecycleGeneration ?? 0) + 1;
    this._mcpBridge?.destroy();
    void this._externalMcp?.close();
    this._externalMcp = null;
    this._semantic?.destroy();
    this._onboarding?.dispose();
    this._views?.dispose();
    this._orders?.dispose();
  }

  /** Lazy external-MCP manager; null until first configured use. */
  externalMcp(): ExternalMcpManager {
    if (!this._externalMcp) {
      this._externalMcp = new ExternalMcpManager(
        () => this.settings.mcpClientServers,
        this.manifest.version,
        {
          resolveHeaders: (config): Record<string, string> => {
            const token = readMcpToken(this.secrets(), config);
            return token ? { authorization: `Bearer ${token}` } : {};
          },
        },
      );
    }
    return this._externalMcp;
  }

  /** External servers' namespaced tool lists (empty when none are configured/reachable). */
  async externalMcpTools(): Promise<AnthropicToolDef[]> {
    if (this.settings.mcpClientServers.every((s) => !s.enabled)) return [];
    return externalAnthropicTools(await this.externalMcp().servers());
  }

  /** Route an mcp__<server>__<tool> call to its server. */
  async callExternalMcp(name: string, args: Record<string, unknown>): Promise<string> {
    return this.externalMcp().call(name, args);
  }

  // ---------- settings ----------

  /** Obsidian's OS-encrypted secret store, unavailable when Obsidian does not provide it. */
  secrets(): SecretStore {
    this._secrets ??= createSecretStore(this.app);
    return this._secrets;
  }

  /** Credentials the secret store would not accept on the last write. */
  secretsWriteFailures(): readonly SecretField[] {
    return this.unverifiedSecrets;
  }

  async loadSettings(): Promise<void> {
    await this.batchRuns().waitForSubmissions();
    const raw = (await this.loadData()) as PersistedData | null;
    const loaded = resolveSettings(raw);
    this.convState = fromPersisted({ conversations: raw?.conversations, activeId: raw?.activeConversationId });
    this.conversations().restoreTurnActivities();
    this.build().restoreState(raw?.buildRuns, raw?.activeBuildRunId);
    this.orders().restore(raw?.standingOrders, raw?.orderEditQueue);
    this.publishing().restore(raw?.published);
    this.batchRuns().restore(raw?.utilityBatches);
    this.optimizeState = normalizeOptimizeState(raw?.optimize);

    // Any plaintext credential still in data.json moves to the secret store now,
    // then the file is rewritten without it. Must run after buildRuns is restored:
    // the persist below serializes them, and empty state here would wipe them.
    const store = this.secrets();
    const { moved, settings } = moveToStore(loaded, store);
    this.settings = hydrate(settings, store);
    const agent: unknown = Platform.isMobile ? null : this.app.loadLocalStorage?.(ACP_AGENT_STORAGE_KEY);
    this.acpAgent = isRecord(agent) && typeof agent.command === "string" && typeof agent.sessionScope === "string"
      ? { command: agent.command, sessionScope: agent.sessionScope }
      : null;
    this.settings.acpCommand = this.acpAgent?.command ?? "";
    this._acpProvider = null;
    this._router = null;
    this._mcpServersSnapshot = JSON.stringify(this.settings.mcpClientServers);
    if (moved.length > 0) {
      await this.persist();
      new Notice(movedNotice(moved), 15000);
    }
  }

  /** Write settings + conversation history back to data.json, minus credentials. */
  async persist(): Promise<void> {
    const result = (this.persistChain ?? Promise.resolve()).catch(() => {}).then(async () => {
      const store = this.secrets();
      // Credentials the store proved it holds are dropped here; any the backend
      // silently refused stay in the file so they are not lost from both places.
      const stripped = stripVerifiedSecrets(this.settings, store);
      this.unverifiedSecrets = stripped.unverified;
      const vaultSettings: Partial<PluginSettings> = stripped.settings;
      delete vaultSettings.acpCommand;
      const data = JSON.parse(JSON.stringify({
        settings: vaultSettings,
        conversations: this.convState.conversations,
        activeConversationId: this.convState.activeId,
        ...this.orders().serializeState(),
        ...this.publishing().serializeState(),
        optimize: this.optimizeState,
        ...this.batchRuns().serializeState(),
        ...this.build().serializeState(),
      })) as PersistedData;
      await this.saveData(data);
    });
    this.persistChain = result.catch(() => {});
    await result;
  }

  async saveSettings(): Promise<void> {
    // Credentials go to the secret store first; persist() then strips them.
    syncSecrets(this.settings, this.secrets());
    await this.persist();
    const command = this.settings.acpCommand.trim();
    if (!Platform.isMobile && command !== (this.acpAgent?.command ?? "")) {
      const agent = command ? { command, sessionScope: crypto.randomUUID() } : null;
      this.app.saveLocalStorage(ACP_AGENT_STORAGE_KEY, agent);
      this.acpAgent = agent;
      this._acpProvider?.cancelAll();
      this._acpProvider = null;
    }
    // Rebuild providers if any credentials/hosts changed.
    this._router = null;
    void this._modelCatalogs?.claude.refresh();
    // External MCP server list changed → drop stale sessions so they reconnect fresh.
    const serversJson = JSON.stringify(this.settings.mcpClientServers);
    if (this._mcpServersSnapshot !== serversJson) {
      this._mcpServersSnapshot = serversJson;
      if (this._externalMcp) void this._externalMcp.close();
    }
    this._semantic?.onSettingsChanged();
    this.refreshViews();
    await this.syncMcpServer();
    for (const listener of this.settingsListeners ?? []) listener();
  }

  // ---------- conversation history ----------

  /** Every chat project available in this vault (chat-project notes + Research Desk projects). */
  async listChatProjects(): Promise<ChatProject[]> {
    return listChatProjects(this.app, this.research().researchRepository());
  }

  /** The chat project a conversation is scoped to, or null when it has none. */
  async chatProjectFor(conversationId: string | null): Promise<ChatProject | null> {
    if (!conversationId) return null;
    const projectId = this.conversations().list().find((c) => c.id === conversationId)?.projectId ?? null;
    if (!projectId) return null;
    const projects = await this.listChatProjects();
    return projects.find((p) => p.id === projectId) ?? null;
  }

  async browseConversations(): Promise<void> {
    const view = await this.views().activateView();
    view?.openHistory();
  }

  async deleteActiveConversation(): Promise<void> {
    const active = this.conversations().getActive();
    if (!active) {
      new Notice("No active conversation to delete.");
      return;
    }
    await this.conversations().delete(active.id);
    const view = await this.views().activateView();
    if (!view) return;
    const next =this.conversations().getActive();
    if (next) view.loadConversation(next);
    else view.resetToEmpty();
    new Notice(`Deleted “${active.title}”.`);
  }

  // ---------- MCP bridge ----------

  syncMcpServer(): Promise<void> {
    return this.mcpBridge().sync();
  }

  private resolvedMcpToken(): string {
    return this.mcpBridge().resolvedToken();
  }

  mcpRunning(): boolean {
    return this.mcpBridge().running();
  }

  mcpStats(): { running: boolean; port: number | null; activeRequests: number; handledRequests: number } {
    return this.mcpBridge().stats();
  }

  async setMcpEnabled(enabled: boolean): Promise<void> {
    return this.mcpBridge().setEnabled(enabled);
  }

  refreshViews(): void {
    for (const leaf of this.app.workspace.getLeavesOfType(CHAT_VIEW_TYPE)) {
      const v = leaf.view;
      if (v instanceof ChatView) {
        v.refreshModelLabel();
        void v.refreshBackendPill();
        void v.refreshContextStatus();
      }
    }
    for (const leaf of this.app.workspace.getLeavesOfType(RESEARCH_DESK_VIEW_TYPE)) if (leaf.view instanceof ResearchView) void leaf.view.render();
  }

  // ---------- providers ----------

  private chatCliProvider(): CliProvider {
    const router = this.router();
    switch (this.settings.chatBackend) {
      case "codex-cli": return router.codexCli;
      case "opencode-cli": return router.opencodeCli;
      case "agy-cli": return router.agyCli;
      case "acp-cli": return router.acpCli;
      default: return router.claudeCli;
    }
  }

  router(): ProviderRouter {
    if (this._router && !this._router.hasCurrentAnthropicEnvironment()) this._router = null;
    const runtime = this.cliRuntime();
    this._cliProvider ??= new CliProvider(claudeBackend, runtime, () => this.vaultBasePath());
    this._codexProvider ??= new CliProvider(codexBackend, runtime, () => this.vaultBasePath());
    this._opencodeProvider ??= new CliProvider(opencodeBackend, runtime, () => this.vaultBasePath());
    this._agyProvider ??= new CliProvider(agyBackend, runtime, () => this.vaultBasePath());
    const agent = this.acpAgent;
    this._acpProvider ??= new CliProvider(acpBackendFor(() => agent?.command ?? "", agent?.sessionScope), runtime, () => this.vaultBasePath());
    if (!this._router) {
      const router: ProviderRouter = new ProviderRouter(this.settings, () => this.utilityRouting().resolveSession(), {
        cliRuntime: runtime,
        isMobile: Platform.isMobile,
        cliProvider: this._cliProvider,
        codexProvider: this._codexProvider,
        opencodeProvider: this._opencodeProvider,
        agyProvider: this._agyProvider,
        acpProvider: this._acpProvider,
        deviceProvider: new DeviceProvider(this.settings.chatBackend === "device" ? this.deviceChat() : null),
        modelCapabilities: (modelId) => this.modelCatalogs().claude.capabilities(modelId),
        refreshModelCatalog: () => router === this.router() ? this.modelCatalogs().claude.refresh(true) : undefined,
      });
      this._router = router;
    }
    return this._router;
  }

  testAcpCommand(command: string): ReturnType<CliProvider["test"]> {
    const candidate = command.trim();
    if (candidate === this.acpAgent?.command) return this.router().acpCli.test();
    return new CliProvider(acpBackendFor(() => candidate), this.cliRuntime()).test();
  }

  private _deviceChat?: DeviceChatClient;
  deviceChatBusy(): boolean { return this._deviceChat?.busy() ?? false; }
  deviceChat(): DeviceChatClient {
    if (!this._deviceChat) {
      this._deviceChat = new DeviceChatClient(createEmbedWorker, () => {
        if (Platform.isMobile) this._semantic?.pauseForDeviceChat();
      });
      this.registerDomEvent(document, "visibilitychange", () => {
        if (document.hidden) this._deviceChat?.cancel();
      });
    }
    return this._deviceChat;
  }

  /** Lazy ontology registry; null while the feature is disabled. IO is wired here; logic is pure. */
  ontology(): OntologyRegistry | null {
    if (!this.settings.ontologyEnabled) return null;
    if (!this._ontology) {
      this._ontology = new OntologyRegistry({
        listSchemaNotes: async () => {
          const folder = normalizePath(this.settings.ontologyFolder);
          const out: Array<{ path: string; frontmatter?: Record<string, unknown> | undefined; body: string }> = [];
          for (const f of this.app.vault.getMarkdownFiles()) {
            if (f.path !== folder && !f.path.startsWith(`${folder}/`)) continue;
            const fm = this.app.metadataCache.getFileCache(f)?.frontmatter as Record<string, unknown> | undefined;
            out.push({ path: f.path, frontmatter: fm, body: await this.app.vault.cachedRead(f) });
          }
          return out;
        },
        parseYaml: (src) => parseYaml(src) as unknown,
      });
    }
    return this._ontology;
  }

  composeSystemPrompt(opts?: { agent?: boolean; plan?: boolean; project?: ChatProject | null; compact?: boolean }): string {
    let base = opts?.compact ? this.settings.systemPrompt : `${this.settings.systemPrompt}\n\n${DESIGN_SYSTEM_PROMPT}`;
    const digest = this.ontology()?.digest();
    if (digest) base = `${base}\n\n${digest}`;
    if (opts?.project) base = `${base}\n\n${projectSystemPrompt(opts.project)}`;
    if (opts?.agent) base = `${base}\n\n${AGENT_INSTRUCTION}`;
    if (opts?.agent && opts?.plan) base = `${base}\n\n${PLAN_MODE_INSTRUCTION}`;
    return base;
  }

  /** Vault tools for the in-chat agent loop, options refreshed from settings on every call. */
  agentTools(): VaultTools {
    const opts = vaultToolOptions(this, this.settings.agentAllowWrites, "companion");
    if (!this.agentVaultTools) this.agentVaultTools = new VaultTools(this.app, opts);
    else this.agentVaultTools.setOptions(opts);
    return this.agentVaultTools;
  }

  /** Desktop only: the Node ports shared by every CLI chat backend. Tests override `_cliRuntime`. */
  cliRuntime(): CliRuntime | null {
    return this.cliChat().runtime();
  }

  async cliTurnRunner(opts: CliTurnRunnerOptions): Promise<AgentTurnRunner> {
    return this.cliChat().turnRunner(opts);
  }

  invalidateCliSession(conversationId: string): void {
    this._cliChat?.invalidate(conversationId);
  }

  interruptCliTurn(conversationId: string): void {
    this._cliChat?.interrupt(conversationId);
  }

  async closeCliSessions(): Promise<void> {
    await this._cliChat?.closeAll();
  }

  async setConversationCliSession(conversationId: string, sessionId: string, sessionScope?: string): Promise<void> {
    return this.conversations().setCliSession(conversationId, sessionId, sessionScope);
  }

  /**
   * Defuddle capture for chat's "Attach page content" affordance. Undefined in
   * headless/test environments (no DOMParser) — callers hide the offer then.
   * Every call is an explicit user action; nothing fetches automatically.
   */
  captureWebPage(): WebCapture | undefined {
    if (typeof DOMParser === "undefined") return undefined;
    return (url: string) => captureWebSource(url, requestUrlCaptureIo(requestUrl, htmlToMarkdown));
  }

  // ---------- standing orders ----------
  standingOrders(): OrdersController {
    return this.orders().standingOrders();
  }

  // ---------- prompt templates (user slash commands) ----------
  /** Load every prompt-template note in the templates folder (vault is the source of truth). */
  async promptTemplates(): Promise<PromptTemplate[]> {
    const folder = normalizePath(this.settings.templatesFolder).replace(/\/+$/, "");
    if (!folder) return [];
    const prefix = `${folder}/`;
    const out: PromptTemplate[] = [];
    for (const f of this.app.vault.getMarkdownFiles()) {
      if (!f.path.startsWith(prefix)) continue;
      try {
        const fm = (this.app.metadataCache.getFileCache(f)?.frontmatter as Record<string, unknown> | undefined) ?? {};
        const body = stripFrontmatter(await this.app.vault.cachedRead(f));
        const template = parseTemplateNote(f.path, f.basename, fm, body);
        if (template) out.push(template);
      } catch (e) {
        console.debug("Claude Companion: skipping unreadable template", f.path, e);
      }
    }
    out.sort((a, b) => a.name.localeCompare(b.name));
    return out;
  }

  /** Scaffold a template note with the frontmatter schema and open it for editing. */
  async createPromptTemplate(): Promise<void> {
    const folder = normalizePath(this.settings.templatesFolder);
    await ensureVaultFolder(this.app, folder);
    let path = normalizePath(`${folder}/My template.md`);
    for (let i = 2; this.app.vault.getAbstractFileByPath(path); i++) {
      path = normalizePath(`${folder}/My template ${i}.md`);
    }
    const file = await this.app.vault.create(path, TEMPLATE_SCAFFOLD);
    await this.app.workspace.getLeaf(false).openFile(file);
    new Notice("Template created — edit the prompt, then run it as /my-template in chat.");
  }

  /** Open an artifact per the user's setting: in-app fullscreen, or a browser. */
  openArtifact(html: string, title: string): void {
    this.openArtifactWith(html, title, this.settings.artifactOpenTarget);
  }

  /** Open an artifact with an explicit target (split-button dropdown). */
  openArtifactWith(html: string, title: string, target: ArtifactOpenTarget): void {
    if (target === "obsidian") {
      new ArtifactModal(this.app, html, title).open();
    } else {
      void openArtifactExternally(html, title, target);
    }
  }

  /** Absolute path of the current vault, or null if not a desktop file vault. */
  vaultBasePath(): string | null {
    const adapter = this.app.vault.adapter;
    return adapter instanceof FileSystemAdapter ? adapter.getBasePath() : null;
  }

  /** Optimize brain: tag merges, link weave, type weave. */
  optimize(): OptimizeFeature {
    return (this._optimize ??= buildOptimize(this, { state: { get: () => this.optimizeState, set: (next) => { this.optimizeState = next; } } }));
  }

  async loadedOntology(): Promise<OntologyRegistry | null> {
    return loadedOntology(this.ontology());
  }

  publish(): PublishController {
    return this.publishing().publish();
  }
}
