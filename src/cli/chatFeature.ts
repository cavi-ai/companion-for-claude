// Owns the CLI chat session pool, scoped loopback chat bridge, backend routing, and desktop runtime caching.

import { FileSystemAdapter, Platform, type App } from "obsidian";
import type { AgentTurnRunner } from "../agent/loop";
import { toolAccess, type ToolRunKind } from "../agent/toolAccess";
import { generateToken } from "../mcp/clientConfig";
import { catalogPromptProvider, composeResourceProviders, substrateResourceProvider, vaultResourceProvider } from "../mcp/providers";
import type { McpHttpServer } from "../mcp/server";
import type { VaultTools } from "../mcp/vaultTools";
import type { ChatProject } from "../projects/model";
import type { CliProvider } from "../providers/cliProvider";
import type { ProviderRouter } from "../providers/router";
import type { PromptTemplate } from "../templates/promptTemplates";
import type { PluginSettings } from "../types";
import { mcpConfigJson, parseMcpConfig } from "./argv";
import { acpBackend } from "./backends/acp";
import { agyBackend } from "./backends/agy";
import { claudeBackend } from "./backends/claude";
import { codexBackend } from "./backends/codex";
import { opencodeBackend } from "./backends/opencode";
import type { CliBackend } from "./backends/types";
import { bridgeTools, cliAllowedTools, mayAskAgentAction, type InteractiveToolDeps } from "./bridgeTools";
import { cliNotReadyText } from "./notReady";
import { createNodeCliRuntime, type CliRuntime } from "./runtime";
import { CliSession } from "./session";
import { CliSessionPool, type PoolEntry } from "./sessionPool";

export interface CliTurnRunnerOptions {
  conversationId: string;
  run: ToolRunKind;
  model: string;
  deps: InteractiveToolDeps;
  transcript: string;
  resumeSessionId?: string;
}

export interface CliChatFeatureDeps {
  app: App;
  settings: () => PluginSettings;
  manifestVersion: () => string;
  router: () => ProviderRouter;
  agentTools: () => VaultTools;
  vaultBasePath: () => string | null;
  memoryNotePath: () => string;
  promptTemplates: () => Promise<PromptTemplate[]>;
  chatProjectFor: (conversationId: string) => Promise<ChatProject | null>;
  composeSystemPrompt: (opts?: { agent?: boolean; plan?: boolean; project?: ChatProject | null; compact?: boolean }) => string;
  setConversationCliSession: (conversationId: string, sessionId: string, sessionScope?: string) => Promise<void>;
  runtimeOverride: {
    get(): CliRuntime | null | undefined;
    set(next: CliRuntime | null | undefined): void;
  };
}

export class CliChatFeature {
  private _pool?: CliSessionPool<CliSession>;

  constructor(private readonly deps: CliChatFeatureDeps) {}

  private get pool(): CliSessionPool<CliSession> {
    return (this._pool ??= new CliSessionPool<CliSession>(3));
  }

  /** Desktop only: the Node ports shared by every CLI chat backend. Tests override via `runtimeOverride`. */
  runtime(): CliRuntime | null {
    const cached = this.deps.runtimeOverride.get();
    if (cached !== undefined) return cached;
    if (Platform.isMobile || !(this.deps.app.vault.adapter instanceof FileSystemAdapter)) {
      this.deps.runtimeOverride.set(null);
      return null;
    }
    const created = createNodeCliRuntime();
    this.deps.runtimeOverride.set(created);
    return created;
  }

  async turnRunner(opts: CliTurnRunnerOptions): Promise<AgentTurnRunner> {
    const settings = this.deps.settings();
    const id = this.backendFor(settings.chatBackend).id;
    const cli = this.deps.router().get(id) as CliProvider;
    const backend = id === "acp-cli" ? cli.backend : this.backendFor(settings.chatBackend);
    const executable = cli.executable();
    if (!executable) {
      const probe = cli.probe();
      throw new Error(
        probe
          ? cliNotReadyText(backend, probe)
          : `${backend.label} not found.`,
      );
    }
    const runtime = this.runtime();
    const cwd = this.deps.vaultBasePath();
    if (!runtime || !cwd) throw new Error(`${backend.label} runs on desktop only.`);
    const vaultDefs = this.deps.agentTools().definitions();
    const allowedTools = cliAllowedTools(vaultDefs, toolAccess(opts.run, vaultDefs));
    const signature = JSON.stringify({ run: opts.run, backend: backend.id, command: backend.protocol?.commandLine(), model: opts.model, allowedTools, writes: settings.agentAllowWrites });
    const open = () => this.openSession(opts, { backend, executable, runtime, cwd, allowedTools });
    return this.pool.acquire(opts.conversationId, signature, open, { fresh: !!opts.resumeSessionId });
  }

  invalidate(conversationId: string): void {
    this._pool?.invalidate(conversationId);
  }

  interrupt(conversationId: string): void {
    this._pool?.interrupt(conversationId);
  }

  async close(conversationId: string): Promise<void> {
    await this._pool?.close(conversationId);
  }

  async closeAll(): Promise<void> {
    await this._pool?.closeAll();
  }

  /** The CLI backend the settings currently select for chat, defaulting to Claude Code for any non-CLI value. */
  private backendFor(chatBackend: PluginSettings["chatBackend"]): CliBackend {
    if (chatBackend === "codex-cli") return codexBackend;
    if (chatBackend === "opencode-cli") return opencodeBackend;
    if (chatBackend === "agy-cli") return agyBackend;
    if (chatBackend === "acp-cli") return acpBackend;
    return claudeBackend;
  }

  private async createChatBridge(binding: { deps: InteractiveToolDeps; run: ToolRunKind; backend: CliBackend }): Promise<{ server: McpHttpServer; port: number; token: string }> {
    const { McpHttpServer } = await import("../mcp/server");
    const token = generateToken();
    const registry = bridgeTools(this.deps.agentTools(), {
      run: binding.run,
      deps: binding.deps,
      permissionPrompt: binding.backend.supportsPermissionPrompt,
      unavailable: (name) => this.deps.agentTools().unavailable(name),
    });
    const server = new McpHttpServer(
      {
        port: 0,
        token,
        serverInfo: { name: "obsidian-vault", version: this.deps.manifestVersion() },
        resources: composeResourceProviders(
          substrateResourceProvider(this.deps.app, { call: (n, a) => this.deps.agentTools().call(n, a), memoryPath: () => this.deps.memoryNotePath() }),
          vaultResourceProvider(this.deps.app),
        ),
        prompts: catalogPromptProvider(() => this.deps.promptTemplates()),
      },
      registry,
      (level, message) => { if (level === "error") console.error("[Claude Companion chat bridge]", message); },
    );
    await server.start();
    const addr = server.address();
    if (!addr) {
      await server.stop();
      throw new Error("The chat bridge did not bind.");
    }
    return { server, port: addr.port, token };
  }

  /** A new CLI session with its own chat bridge and temp files; on failure everything it opened is released. */
  private async openSession(
    opts: CliTurnRunnerOptions,
    { backend, executable, runtime, cwd, allowedTools }: { backend: CliBackend; executable: string; runtime: CliRuntime; cwd: string; allowedTools: string[] },
  ): Promise<PoolEntry<CliSession>> {
    const project = await this.deps.chatProjectFor(opts.conversationId);
    const systemPrompt = this.deps.composeSystemPrompt({ agent: backend.supportsMcp, plan: backend.supportsMcp && opts.run === "plan", project });
    const promptFile = backend.processModel === "persistent" && !backend.protocol ? await runtime.writeSystemPromptFile(systemPrompt) : "";
    let mcpConfigFile = "";
    let bridge: McpHttpServer | null = null;
    const release = async (): Promise<void> => {
      await bridge?.stop();
      if (promptFile) await runtime.removeFile(promptFile);
      if (mcpConfigFile) await runtime.removeFile(mcpConfigFile);
    };
    try {
      const started = backend.supportsMcp ? await this.createChatBridge({ deps: opts.deps, run: opts.run, backend }) : null;
      bridge = started?.server ?? null;
      const mcpConfig = started ? mcpConfigJson(started.port, started.token) : "";
      const maxTurns = this.deps.settings().agentMaxIterations;
      let session: CliSession;
      let sessionIdToPersist: string | undefined;
      if (backend.protocol) {
        const { connect, sessionScope } = backend.protocol;
        const { confirmAgentAction } = opts.deps;
        const argv = backend.buildArgv({ model: opts.model, systemPromptFile: "", mcpConfigJson: "", allowedTools, maxTurns, cwd });
        session = new CliSession({
          backend,
          spawn: () => connect(runtime.spawn(executable, argv, cwd), {
            cwd,
            model: opts.model,
            systemPrompt,
            ...(mcpConfig ? { mcp: parseMcpConfig(mcpConfig) } : {}),
            ...(opts.resumeSessionId ? { resumeSessionId: opts.resumeSessionId } : {}),
            confirm: async (action) =>
              mayAskAgentAction(opts.run, this.deps.settings().agentAllowWrites, action.kind) && await confirmAgentAction?.(action) === true,
          }),
          onSessionId: (id) => void this.deps.setConversationCliSession(opts.conversationId, id, sessionScope),
          ...(opts.transcript ? { transcript: opts.transcript } : {}),
        });
      } else if (backend.processModel === "persistent") {
        mcpConfigFile = runtime.writeMcpConfigFile
          ? await runtime.writeMcpConfigFile(mcpConfig)
          : await runtime.writeSystemPromptFile(mcpConfig);
        const sessionId = opts.resumeSessionId ?? crypto.randomUUID();
        const argvInput = {
          model: opts.model,
          systemPromptFile: promptFile,
          mcpConfigJson: mcpConfig,
          mcpConfigFile,
          allowedTools,
          maxTurns,
          cwd,
          ...(opts.resumeSessionId ? { resumeSessionId: opts.resumeSessionId } : { sessionId }),
        };
        const argv = backend.buildArgv(argvInput);
        session = new CliSession({ backend, spawn: () => runtime.spawn(executable, argv, cwd), ...(opts.transcript ? { transcript: opts.transcript } : {}) });
        sessionIdToPersist = sessionId;
      } else {
        session = new CliSession({
          backend,
          spawnTurn: (argv, env) => runtime.spawn(executable, argv, cwd, env),
          argvTemplate: { model: opts.model, systemPromptFile: "", mcpConfigJson: mcpConfig, allowedTools, maxTurns, cwd },
          systemPromptText: systemPrompt,
          onSessionId: (id) => void this.deps.setConversationCliSession(opts.conversationId, id),
          ...(opts.transcript ? { transcript: opts.transcript } : {}),
          ...(opts.resumeSessionId ? { initialSessionId: opts.resumeSessionId } : {}),
        });
      }
      if (sessionIdToPersist) await this.deps.setConversationCliSession(opts.conversationId, sessionIdToPersist);
      return { session, release };
    } catch (error) {
      await release();
      throw error;
    }
  }
}
