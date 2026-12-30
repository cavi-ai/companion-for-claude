import { chatBackendForRuntime } from "./runtimeBackend";
import type { PluginSettings } from "../types";
import type { Provider, ProviderId, TaskRole, CompletionRequest } from "./types";
import { AnthropicProvider, type AnthropicProviderOptions } from "./anthropic";
import { OllamaProvider } from "./ollama";
import { ollamaKey, supportsOllamaChat } from "./localModels";
import { OpenAICompatProvider } from "./openaiCompat";
import { DeviceProvider } from "./device";
import { CliProvider } from "./cliProvider";
import { acpBackend } from "../cli/backends/acp";
import { agyBackend } from "../cli/backends/agy";
import { claudeBackend } from "../cli/backends/claude";
import { codexBackend } from "../cli/backends/codex";
import { opencodeBackend } from "../cli/backends/opencode";
import type { CliBackend } from "../cli/backends/types";
import type { CliRuntime } from "../cli/runtime";
import { readAnthropicEnv, type AnthropicEnv } from "./env";
import { modelMissing, resolveModelId } from "../claude/models";
import type { ModelCapabilities } from "../models/catalog";
import {
  resolveUtilityForRuntime as applyUtilityRuntimePolicy,
  sanitizeEndpointForDisplay,
  isLiteralLocalEndpoint,
  UtilityUnavailableError,
  type UnavailableUtilityResolution,
  type UtilityFallbackApproval,
  type UtilityRuntimeResolution,
} from "./endpointPolicy";
import { providerFailureMessage } from "./errorHints";
import { RefusalError } from "./refusal";
import type { ResearchModelStatus } from "../research/researchModel";

export interface ProviderSelection {
  provider: Provider;
  model: string;
  /** Sanitized endpoint snapshot for accurate, secret-safe error attribution. */
  endpoint?: string;
}

export type UtilitySelectionResolver = () => Promise<ProviderSelection>;

export type RuntimeUtilitySelection =
  | (Extract<UtilityRuntimeResolution, { state: "configured-provider" | "approved-Claude-fallback" }> & ProviderSelection)
  | Exclude<UtilityRuntimeResolution, { state: "configured-provider" | "approved-Claude-fallback" }>;

export interface UtilityFallbackConsentContext {
  /** Opaque in-memory identity for this exact provider/router revision. */
  identity: object;
  /** Non-secret identity for the configured source and displayed destination. */
  destinationFingerprint: string;
  configuredBackend: "ollama" | "custom";
  configuredEndpoint: string;
  fallbackProvider: "anthropic";
  fallbackEndpoint: string;
}

export type BufferedCompletionInput = {
  system: string;
  user: string;
  maxTokens?: number;
  temperature?: number;
  responseFormat?: "json";
  responseSchema?: Record<string, unknown>;
  thinking?: CompletionRequest["thinking"];
  signal?: AbortSignal;
};

/** The provider request for a one-prompt completion. */
export function completionRequest(model: string, req: BufferedCompletionInput): CompletionRequest {
  return {
    system: req.system,
    model,
    maxTokens: req.maxTokens ?? 1024,
    temperature: req.temperature ?? 0,
    messages: [{ role: "user", content: req.user }],
    ...(req.responseFormat ? { responseFormat: req.responseFormat } : {}),
    ...(req.responseSchema ? { responseSchema: req.responseSchema } : {}),
    ...(req.thinking ? { thinking: req.thinking } : {}),
    ...(req.signal ? { signal: req.signal } : {}),
  };
}

export type CliBackendId = "claude-cli" | "codex-cli" | "opencode-cli" | "agy-cli" | "acp-cli";

export interface ChatCapabilities {
  /** In-chat vault actions are offered: Act on vault, Plan Mode, implement-from-reply. */
  agentActions: boolean;
  /** The Claude model controls (thinking, effort, temperature) apply to this backend. */
  claudeControls: boolean;
  /** Usage bills per token, so the gauge shows a cost estimate. */
  metered: boolean;
  /** A local model answers: media is dropped, the gauge says "local". */
  local: boolean;
  /** The turn runs through a CLI session (Claude Code, Codex, or OpenCode). */
  cli: boolean;
  /** Which CLI backend, when `cli` is true. */
  cliBackend?: CliBackendId;
}

/** A cancellable buffered completion: the provider's stream, settled at once when the signal aborts. */
function streamUntilAbort(provider: Provider, req: CompletionRequest, signal: AbortSignal): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const aborted = (): Error => new DOMException("The request was aborted.", "AbortError");
    if (signal.aborted) {
      reject(aborted());
      return;
    }
    let text = "";
    const onAbort = (): void => reject(aborted());
    const finish = (settle: () => void): void => {
      signal.removeEventListener("abort", onAbort);
      settle();
    };
    signal.addEventListener("abort", onAbort, { once: true });
    provider
      .stream(req, {
        onText: (delta) => {
          text += delta;
        },
        onDone: (full) => finish(() => resolve(typeof full === "string" ? full : text)),
        onError: (error) => finish(() => reject(error)),
        onRefusal: (details) => finish(() => reject(new RefusalError(details))),
        onTruncated: () => finish(() => reject(new Error("The model reply was cut short. Retry with a smaller selection."))),
      })
      .then(
        () => finish(() => resolve(text)),
        (error: unknown) => finish(() => reject(error instanceof Error ? error : new Error(String(error)))),
      );
  });
}

/**
 * Builds providers from settings and routes a task to the right one:
 * - "chat"    → the user's primary provider (Claude by default)
 * - "utility" → the configured utility backend (summaries, tagging, ingestion).
 * Runtime-specific fallback is explicit through resolveUtilityForRuntime().
 */
export class ProviderRouter {
  readonly anthropic: AnthropicProvider;
  readonly ollama: OllamaProvider;
  readonly openaiCompat: OpenAICompatProvider;
  readonly device: Provider;
  readonly claudeCli: CliProvider;
  readonly codexCli: CliProvider;
  readonly opencodeCli: CliProvider;
  readonly agyCli: CliProvider;
  readonly acpCli: CliProvider;
  private readonly cliProviders: Record<CliBackendId, CliProvider>;
  private readonly anthropicEnv: AnthropicEnv;
  private readonly utilityConsentIdentity = Object.freeze({});

  constructor(
    private settings: PluginSettings,
    private utilitySelectionResolver?: UtilitySelectionResolver,
    private options: { isMobile?: boolean; cliRuntime?: CliRuntime | null; cliProvider?: CliProvider; codexProvider?: CliProvider; opencodeProvider?: CliProvider; agyProvider?: CliProvider; acpProvider?: CliProvider; deviceProvider?: Provider; modelCapabilities?: (modelId: string) => ModelCapabilities; refreshModelCatalog?: AnthropicProviderOptions["refreshModelCatalog"] } = {},
  ) {
    this.anthropicEnv = readAnthropicEnv();
    this.anthropic = new AnthropicProvider({
      mode: settings.authMode,
      apiKey: settings.apiKey,
      oauthToken: settings.oauthToken,
      baseUrl: settings.baseUrl,
      env: this.anthropicEnv,
    }, {
      ...(options.modelCapabilities ? { capabilities: options.modelCapabilities } : {}),
      ...(options.refreshModelCatalog ? { refreshModelCatalog: options.refreshModelCatalog } : {}),
      testModel: () => resolveModelId(settings.model, settings.customModel),
    });
    this.ollama = new OllamaProvider(settings.ollamaHost, settings.ollamaModel);
    this.openaiCompat = new OpenAICompatProvider(settings.openaiCompatHost, settings.openaiCompatModel, settings.openaiCompatKey);
    this.device = options.deviceProvider ?? new DeviceProvider(null);
    const runtime = options.cliRuntime ?? null;
    this.claudeCli = options.cliProvider ?? new CliProvider(claudeBackend, runtime);
    this.codexCli = options.codexProvider ?? new CliProvider(codexBackend, runtime);
    this.opencodeCli = options.opencodeProvider ?? new CliProvider(opencodeBackend, runtime);
    this.agyCli = options.agyProvider ?? new CliProvider(agyBackend, runtime);
    this.acpCli = options.acpProvider ?? new CliProvider(acpBackend, runtime);
    this.cliProviders = { "claude-cli": this.claudeCli, "codex-cli": this.codexCli, "opencode-cli": this.opencodeCli, "agy-cli": this.agyCli, "acp-cli": this.acpCli };
  }

  private static readonly cliBackends: Record<CliBackendId, Pick<CliBackend, "supportsMcp">> = { "claude-cli": claudeBackend, "codex-cli": codexBackend, "opencode-cli": opencodeBackend, "agy-cli": agyBackend, "acp-cli": acpBackend };

  /** The chat model configured for the selected CLI backend. */
  private cliModel(id: CliBackendId): string {
    if (id === "claude-cli") return this.settings.claudeCodeModel.trim();
    if (id === "codex-cli") return this.settings.codexModel;
    if (id === "agy-cli") return this.settings.agyModel;
    if (id === "acp-cli") return this.settings.acpModel;
    return this.settings.opencodeModel;
  }

  /** Whether an environment-auth provider still represents the live process environment. */
  hasCurrentAnthropicEnvironment(): boolean {
    if (this.settings.authMode !== "environment") return true;
    const current = readAnthropicEnv();
    return (
      current.ANTHROPIC_API_KEY === this.anthropicEnv.ANTHROPIC_API_KEY &&
      current.ANTHROPIC_AUTH_TOKEN === this.anthropicEnv.ANTHROPIC_AUTH_TOKEN &&
      current.ANTHROPIC_BASE_URL === this.anthropicEnv.ANTHROPIC_BASE_URL
    );
  }

  get(id: ProviderId): Provider {
    if (id === "device") return this.device;
    if (id === "ollama") return this.ollama;
    if (id === "openai-compat") return this.openaiCompat;
    if (id === "claude-cli" || id === "codex-cli" || id === "opencode-cli" || id === "agy-cli" || id === "acp-cli") return this.cliProviders[id];
    return this.anthropic;
  }

  /** The utility model on the Claude backend; empty means the chat model. */
  private claudeUtilityModel(): string {
    return this.settings.utilityModel.trim() || resolveModelId(this.settings.model, this.settings.customModel);
  }

  /** The utility model on the Ollama backend (falls back to the chat model). */
  private ollamaUtilityModel(): string {
    return this.settings.ollamaUtilityModel.trim() || this.settings.ollamaModel;
  }

  /** Resolve which provider + model id to use for a given task role. */
  resolve(role: TaskRole): { provider: Provider; model: string } {
    if (role === "utility") {
      if (this.settings.utilityBackend === "ollama") {
        return { provider: this.ollama, model: this.ollamaUtilityModel() };
      }
      if (this.settings.utilityBackend === "custom") {
        return { provider: this.openaiCompat, model: this.settings.openaiCompatModel };
      }
      return { provider: this.anthropic, model: this.claudeUtilityModel() };
    }
    // Chat honors the chosen backend: "local" forces Ollama, "custom" the
    // OpenAI-compatible endpoint; "claude"/"auto" start on Claude (auto
    // degrades to local on failure — handled in ChatView).
    if (role === "chat") {
      if (this.chatBackend === "device") return { provider: this.device, model: this.settings.deviceChatModel };
      if (this.chatBackend === "claude-cli" || this.chatBackend === "codex-cli" || this.chatBackend === "opencode-cli" || this.chatBackend === "agy-cli" || this.chatBackend === "acp-cli") {
        const id = this.chatBackend;
        const provider = this.cliProviders[id];
        if (provider.available()) return { provider, model: this.cliModel(id) };
      }
      if (this.chatBackend === "local" && this.ollama.hasCredentials()) {
        return { provider: this.ollama, model: this.settings.ollamaModel };
      }
      if (this.chatBackend === "custom" && this.openaiCompat.hasCredentials()) {
        return { provider: this.openaiCompat, model: this.settings.openaiCompatModel };
      }
    }
    return {
      provider: this.anthropic,
      model: resolveModelId(this.settings.model, this.settings.customModel),
    };
  }

  /** The provider that powers the main chat panel. */
  chatProvider(): { provider: Provider; model: string } {
    return this.resolve("chat");
  }

  /** The model behind every explicit research action; null when research AI is off. */
  researchSelection(): { provider: Provider; model: string } | null {
    switch (this.settings.researchModel) {
      case "off":
        return null;
      case "claude":
        return { provider: this.anthropic, model: resolveModelId(this.settings.model, this.settings.customModel) };
      case "local":
        return { provider: this.ollama, model: this.settings.ollamaModel };
      default:
        return this.chatProvider();
    }
  }

  /** Short user-facing provider name for status chips and option labels. */
  providerLabel(provider: Provider): string {
    switch (provider.id) {
      case "anthropic": return "Claude API";
      case "ollama": return "Ollama";
      case "openai-compat": return "Custom endpoint";
      default: return provider.label;
    }
  }

  researchStatus(): ResearchModelStatus {
    const selection = this.researchSelection();
    if (!selection) return { model: "off", providerLabel: "Off", modelId: "", available: true };
    const { provider, model } = selection;
    return { model: this.settings.researchModel, providerLabel: this.providerLabel(provider), modelId: model, available: provider.hasCredentials(), ...(modelMissing(provider.id, model) ? { needsModel: true } : {}) };
  }

  /** Resolve the configured utility backend against mobile endpoint reachability and session consent. */
  resolveUtilityForRuntime(input: {
    isMobile: boolean;
    fallbackApproval?: UtilityFallbackApproval;
  }): RuntimeUtilitySelection {
    const backend = this.settings.utilityBackend;
    const claudeEndpoint = this.anthropic.resolvedEndpoint();
    const endpoint =
      backend === "ollama"
        ? this.settings.ollamaHost
        : backend === "custom"
          ? this.settings.openaiCompatHost
          : claudeEndpoint;
    const resolution = applyUtilityRuntimePolicy({
      backend,
      ...(endpoint !== undefined ? { endpoint } : {}),
      isMobile: input.isMobile,
      claudeAvailable: this.anthropic.hasCredentials(),
      claudeEndpoint,
      ...(input.fallbackApproval ? { fallbackApproval: input.fallbackApproval } : {}),
    });
    if (resolution.state === "approved-Claude-fallback") {
      return {
        ...resolution,
        provider: this.anthropic,
        model: this.claudeUtilityModel(),
        endpoint: sanitizeEndpointForDisplay(claudeEndpoint),
      };
    }
    if (resolution.state === "configured-provider") {
      const selection = this.resolve("utility");
      return {
        ...resolution,
        ...selection,
        endpoint: sanitizeEndpointForDisplay(
          selection.provider.id === "ollama"
            ? this.settings.ollamaHost
            : selection.provider.id === "openai-compat"
              ? this.settings.openaiCompatHost
              : claudeEndpoint,
        ),
      };
    }
    return resolution;
  }

  /**
   * Consent identity for a mobile-local utility endpoint. It includes both the
   * configured source endpoint and the actual resolved Anthropic destination,
   * so a cached decision cannot silently follow a settings/environment change.
   */
  utilityFallbackConsentContext(isMobile: boolean): UtilityFallbackConsentContext | null {
    const resolution = this.resolveUtilityForRuntime({ isMobile });
    if (resolution.state !== "unavailable-loopback") return null;
    const fallbackEndpoint = sanitizeEndpointForDisplay(this.anthropic.resolvedEndpoint());
    return {
      identity: this.utilityConsentIdentity,
      destinationFingerprint: JSON.stringify({
        configuredBackend: resolution.backend,
        configuredEndpoint: resolution.endpoint,
        fallbackProvider: "anthropic",
        fallbackEndpoint,
        fallbackAuthMode: this.settings.authMode,
      }),
      configuredBackend: resolution.backend,
      configuredEndpoint: resolution.endpoint,
      fallbackProvider: "anthropic",
      fallbackEndpoint,
    };
  }

  /** The provider that can read batches submitted to a scope, whichever backend answers utility work now. */
  batchProvider(scope: string): Provider | null {
    const providers: Provider[] = [this.anthropic, this.ollama, this.openaiCompat];
    return providers.find((provider) => provider.batches?.scope === scope) ?? null;
  }

  /** Resolve utility network access through the plugin-owned runtime/privacy gate. */
  async utilitySelection(): Promise<ProviderSelection> {
    if (!this.utilitySelectionResolver) {
      throw new Error("Utility completion requires a runtime resolver; use completeResolved with an explicitly approved selection.");
    }
    return this.utilitySelectionResolver();
  }

  /** Classifier model: the utility selection, or a dedicated local backend that never falls back to Claude. */
  async classifierSelection(input: { isMobile: boolean }): Promise<ProviderSelection> {
    const backend = this.settings.classifierBackend;
    if (backend === "utility") return this.utilitySelection();
    const provider = backend === "ollama" ? this.ollama : this.openaiCompat;
    const host = provider.resolvedEndpoint();
    const resolution = applyUtilityRuntimePolicy({ backend, endpoint: host, isMobile: input.isMobile, claudeAvailable: false });
    if (resolution.state !== "configured-provider") {
      throw new UtilityUnavailableError("The tag classifier endpoint is unavailable and does not fall back to Claude.", resolution as UnavailableUtilityResolution);
    }
    const override = this.settings.classifierModel.trim();
    const model = override || (backend === "ollama" ? this.ollamaUtilityModel() : this.settings.openaiCompatModel);
    return { provider, model, endpoint: sanitizeEndpointForDisplay(host) };
  }

  /** True only for this router's own Ollama or OpenAI-compatible provider whose own host is a literal local address. */
  selectionRunsLocally(selection: ProviderSelection): boolean {
    const own = selection.provider === this.ollama ? this.ollama : selection.provider === this.openaiCompat ? this.openaiCompat : null;
    return own !== null && isLiteralLocalEndpoint(own.resolvedEndpoint());
  }

  /**
   * The API supports tools directly. CLI backends need the chat MCP bridge.
   * Local providers must report tool support for the selected model.
   */
  async chatToolCapable(): Promise<boolean> {
    const { provider, model } = this.chatProvider();
    if (provider.id === "anthropic") return true;
    if (provider.id === "claude-cli" || provider.id === "codex-cli" || provider.id === "opencode-cli" || provider.id === "agy-cli" || provider.id === "acp-cli") {
      return ProviderRouter.cliBackends[provider.id].supportsMcp;
    }
    if (provider.supportsTools !== true || !provider.capabilities) return provider.supportsTools === true;
    try {
      return (await provider.capabilities(model)).includes("tools");
    } catch (e) {
      console.debug("Claude Companion: tool capability check failed for", provider.id, model, e);
      return false;
    }
  }

  chatCapabilities(): ChatCapabilities {
    const { provider } = this.chatProvider();
    if (provider.id === "anthropic") return { agentActions: true, claudeControls: true, metered: !this.anthropic.isOAuth(), local: false, cli: false };
    if (provider.id === "claude-cli" || provider.id === "codex-cli" || provider.id === "opencode-cli" || provider.id === "agy-cli" || provider.id === "acp-cli") {
      const signedIn = provider.hasCredentials();
      return { agentActions: ProviderRouter.cliBackends[provider.id].supportsMcp, claudeControls: false, metered: false, local: false, cli: signedIn, ...(signedIn ? { cliBackend: provider.id } : {}) };
    }
    return { agentActions: false, claudeControls: false, metered: false, local: true, cli: false };
  }

  /**
   * Whether the current chat backend reasons before answering: Claude with
   * thinking toggled on, or a local model whose metadata reports "thinking".
   */
  async chatReasoningActive(thinkingToggled: boolean): Promise<boolean> {
    const { provider, model } = this.chatProvider();
    if (provider.id === "anthropic") return thinkingToggled;
    if (!provider.capabilities) return false;
    try {
      return (await provider.capabilities(model)).includes("thinking");
    } catch (e) {
      console.debug("Claude Companion: thinking capability check failed for", provider.id, model, e);
      return false;
    }
  }

  /**
   * One buffered completion on a role's provider — the shared shape for the
   * summarize/tag/enrich call sites that used to hand-roll resolve+complete.
   */
  async complete(
    role: TaskRole,
    req: BufferedCompletionInput,
  ): Promise<{ text: string; provider: Provider }> {
    const selection = role === "utility" ? await this.utilitySelection() : this.resolve(role);
    return this.completeResolved(selection, req);
  }

  /** Complete with a selection already resolved by the caller's runtime/privacy policy. */
  async completeResolved(
    selection: ProviderSelection,
    req: BufferedCompletionInput,
  ): Promise<{ text: string; provider: Provider }> {
    const { provider, model } = selection;
    const request = completionRequest(model, req);
    try {
      const text = req.signal ? await streamUntilAbort(provider, request, req.signal) : await provider.complete(request);
      return { text, provider };
    } catch (error) {
      if (req.signal?.aborted) throw error;
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(providerFailureMessage(message, provider.id, selection.endpoint), { cause: error });
    }
  }

  /** The configured chat backend mode. */
  get chatBackend(): PluginSettings["chatBackend"] {
    return chatBackendForRuntime(this.settings.chatBackend, this.options.isMobile ?? false);
  }

  /**
   * Whether a local model is actually reachable right now (cached briefly so the
   * indicator and fallback path don't hammer the servers). Returns false fast
   * when no local backend is configured.
   */
  async localAvailable(): Promise<boolean> {
    return (await this.localFallback()) !== null;
  }

  /**
   * The local backend a failed Claude turn can fall back to: Ollama first
   * (the classic path), then the custom OpenAI-compatible endpoint when it's
   * configured. Probes are cached 15s so the fallback decision stays cheap.
   */
  async localFallback(): Promise<{ provider: Provider; model: string } | null> {
    const now = Date.now();
    if (this._localProbe && now - this._localProbe.at < 15000) return this._localProbe.fallback;
    let fallback: { provider: Provider; model: string } | null = null;
    const model = this.settings.ollamaModel.trim();
    const endpointModel = this.settings.openaiCompatModel.trim();
    if (this.ollama.hasCredentials() && model &&
        (await this.ollama.listModels().catch((): string[] => [])).some(id => ollamaKey(id) === ollamaKey(model)) &&
        supportsOllamaChat(await this.ollama.capabilities(model))) {
      fallback = { provider: this.ollama, model };
    } else if (
      this.openaiCompat.hasCredentials() &&
      endpointModel &&
      (await this.openaiCompat.listModels().catch((): string[] => [])).includes(endpointModel)
    ) {
      fallback = { provider: this.openaiCompat, model: endpointModel };
    }
    this._localProbe = { fallback, at: now };
    return fallback;
  }

  private _localProbe: { fallback: { provider: Provider; model: string } | null; at: number } | null = null;
}
