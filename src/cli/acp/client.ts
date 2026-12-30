// The client side of one ACP agent process: version negotiation, session setup, model choice, prompt and cancel.

import { CLI_MCP_SERVER } from "../argv";
import type { CliModel } from "../modelDiscovery";
import type { CliChild } from "../session";
import { isRecord } from "../../records";
import { AcpConnection, AcpError } from "./connection";
import {
  ACP_ERROR, ACP_PROTOCOL_VERSION,
  type AuthStatusResult, type ConfigOption, type HttpMcpServer, type InitializeResult, type PermissionOption, type PermissionOutcome,
  type PermissionRequest, type PromptResult, type SessionResult, type SessionUpdate, type TextContent,
} from "./protocol";
import { isSessionUpdate, isToolCallPatch } from "./updates";

export interface AcpClientHandlers {
  update(update: SessionUpdate): void;
  permission(request: PermissionRequest): Promise<PermissionOutcome>;
}

export interface OpenSessionInput {
  cwd: string;
  model: string;
  systemPrompt: string;
  mcp?: { url: string; token: string };
  resumeSessionId?: string;
}

export interface OpenedSession {
  /** The agent can take this session up again in a later process. */
  resumable: boolean;
  /** Instructions the agent has no field for; they go ahead of the first message. */
  unsentSystemPrompt: string;
  vaultTools: boolean;
}

const modelOption = (options: ConfigOption[] | null | undefined): ConfigOption | undefined =>
  options?.find((option) => option.category === "model" && option.type === "select");

const modelsOf = (option: ConfigOption | undefined): CliModel[] =>
  (option?.options ?? []).flatMap((entry) => ("group" in entry ? entry.options : [entry])).map(({ value, name }) => ({ id: value, label: name }));

export class AcpClient {
  private readonly rpc: AcpConnection;
  private info: InitializeResult | null = null;
  private session: string | null = null;

  constructor(child: CliChild, private readonly handlers: AcpClientHandlers) {
    this.rpc = new AcpConnection(child, {
      notification: (method, params) => {
        if (method !== "session/update" || !this.session || !isRecord(params) || params.sessionId !== this.session) return;
        if (isSessionUpdate(params.update)) this.handlers.update(params.update);
      },
      request: async (method, params) => {
        if (method !== "session/request_permission") throw new AcpError(`Method not found: ${method}`, ACP_ERROR.methodNotFound);
        if (!this.session || !isRecord(params) || params.sessionId !== this.session || !isToolCallPatch(params.toolCall) || !Array.isArray(params.options)) {
          throw new AcpError("Unknown session or malformed permission request", ACP_ERROR.invalidParams);
        }
        const options = (params.options as unknown[]).filter((option): option is PermissionOption =>
          isRecord(option) && typeof option.kind === "string" && typeof option.name === "string" && typeof option.optionId === "string");
        return { outcome: await this.handlers.permission({ sessionId: this.session, toolCall: params.toolCall, options }) };
      },
    });
  }

  get name(): string {
    return this.info?.agentInfo?.title || this.info?.agentInfo?.name || "The agent";
  }

  get version(): string {
    return this.info?.agentInfo?.version ?? "";
  }

  get sessionId(): string | null {
    return this.session;
  }

  private get capabilities(): NonNullable<InitializeResult["agentCapabilities"]> {
    return this.info?.agentCapabilities ?? {};
  }

  /** No file-system or terminal capability is advertised, so the agent never reaches either through Companion. */
  async initialize(): Promise<void> {
    const info = await this.rpc.request<InitializeResult>("initialize", {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientCapabilities: {},
      clientInfo: { name: "claude-companion", title: "Companion", version: "1" },
    });
    this.info = info;
    if (info?.protocolVersion !== ACP_PROTOCOL_VERSION) {
      throw new Error(`${this.name} speaks Agent Client Protocol version ${info?.protocolVersion ?? "unknown"}; Companion supports version ${ACP_PROTOCOL_VERSION}.`);
    }
  }

  /** False only when the agent itself reports that the user must sign in. */
  async signedIn(): Promise<boolean> {
    if (!this.capabilities.auth?.status) return true;
    return (await this.rpc.request<AuthStatusResult>("auth/status", {})).state !== "unauthenticated";
  }

  async open(input: OpenSessionInput): Promise<OpenedSession> {
    const { sessionCapabilities, loadSession, mcpCapabilities } = this.capabilities;
    const resume = sessionCapabilities?.resume ? "session/resume" : loadSession ? "session/load" : null;
    const vaultTools = input.mcp !== undefined && mcpCapabilities?.http === true;
    const mcpServers: HttpMcpServer[] = vaultTools
      ? [{ type: "http", name: CLI_MCP_SERVER, url: input.mcp!.url, headers: [{ name: "Authorization", value: `Bearer ${input.mcp!.token}` }] }]
      : [];
    const native = !!sessionCapabilities?.systemPrompt && input.systemPrompt.trim() !== "";
    const setup = {
      cwd: input.cwd,
      mcpServers,
      ...(native ? { systemPrompt: { mode: "append", content: [{ type: "text", text: input.systemPrompt }] } } : {}),
    };
    let result: SessionResult | null;
    if (input.resumeSessionId) {
      if (!resume) throw new Error(`${this.name} cannot resume a session.`);
      result = await this.authenticated(this.rpc.request<SessionResult | null>(resume, { sessionId: input.resumeSessionId, ...setup }));
      this.session = input.resumeSessionId;
    } else {
      result = await this.authenticated(this.rpc.request<SessionResult>("session/new", setup));
      if (!result?.sessionId) throw new Error(`${this.name} did not return a session.`);
      this.session = result.sessionId;
    }
    const option = modelOption(result?.configOptions);
    if (input.model && (option || !input.resumeSessionId)) await this.selectModel(input.model, option);
    return { resumable: resume !== null, unsentSystemPrompt: native || input.resumeSessionId ? "" : input.systemPrompt, vaultTools };
  }

  private async selectModel(model: string, option: ConfigOption | undefined): Promise<void> {
    if (!option || !modelsOf(option).some(({ id }) => id === model)) {
      throw new Error(`${this.name} does not offer the model ${model}. Choose another model for this chat.`);
    }
    if (option.currentValue !== model) await this.rpc.request("session/set_config_option", { sessionId: this.session, configId: option.id, value: model });
  }

  /** The models a session would offer. An agent that reports them only per session gets one that is discarded when it allows that. */
  async models(cwd: string): Promise<CliModel[]> {
    const sessions = this.capabilities.sessionCapabilities;
    if (sessions?.options) return modelsOf(modelOption((await this.authenticated(this.rpc.request<SessionResult>("session/options", { cwd }))).configOptions));
    const { sessionId, configOptions } = await this.authenticated(this.rpc.request<SessionResult>("session/new", { cwd, mcpServers: [] }));
    const discard = sessions?.delete ? "session/delete" : sessions?.close ? "session/close" : null;
    if (discard) await this.rpc.request(discard, { sessionId }).catch((error: unknown) => console.debug("Claude Companion: ACP session cleanup failed", error));
    return modelsOf(modelOption(configOptions));
  }

  async prompt(texts: string[]): Promise<PromptResult> {
    const prompt: TextContent[] = texts.map((text) => ({ type: "text", text }));
    return this.authenticated(this.rpc.request<PromptResult>("session/prompt", { sessionId: this.session, prompt }));
  }

  cancel(): void {
    if (this.session) this.rpc.notify("session/cancel", { sessionId: this.session });
  }

  private async authenticated<T>(request: Promise<T>): Promise<T> {
    try {
      return await request;
    } catch (error) {
      if (error instanceof AcpError && error.code === ACP_ERROR.authRequired) throw new Error(`${this.name} is not signed in. Sign in with the agent's own command in a terminal, then send again.`, { cause: error });
      throw error;
    }
  }
}
