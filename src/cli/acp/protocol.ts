// Agent Client Protocol v1: the messages Companion sends and reads.
// Schema: https://agentclientprotocol.com/protocol/v1/schema

/** https://agentclientprotocol.com/protocol/v1/initialization */
export const ACP_PROTOCOL_VERSION = 1;

/** https://agentclientprotocol.com/protocol/v1/schema#errorcode */
export const ACP_ERROR = { methodNotFound: -32601, invalidParams: -32602, internal: -32603, authRequired: -32000 } as const;

export interface AcpMessage {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code?: number; message?: string };
}

export interface InitializeResult {
  protocolVersion: number;
  agentCapabilities?: {
    loadSession?: boolean;
    mcpCapabilities?: { http?: boolean };
    auth?: { status?: object | null } | null;
    sessionCapabilities?: {
      resume?: object | null;
      close?: object | null;
      delete?: object | null;
      options?: object | null;
      systemPrompt?: object | null;
    } | null;
  } | null;
  agentInfo?: { name: string; title?: string | null; version: string } | null;
}

/** https://agentclientprotocol.com/protocol/v1/authentication#authentication-status */
export interface AuthStatusResult { state: string }

export interface TextContent { type: "text"; text: string }
export type ContentBlock = TextContent | { type: "image" | "audio" | "resource" | "resource_link" };

/** https://agentclientprotocol.com/protocol/v1/session-setup#http-transport */
export interface HttpMcpServer { type: "http"; name: string; url: string; headers: { name: string; value: string }[] }

export interface SelectValue { value: string; name: string }
export interface SelectGroup { group: string; name: string; options: SelectValue[] }

/** https://agentclientprotocol.com/protocol/v1/session-config-options */
export interface ConfigOption {
  id: string;
  name: string;
  category?: string | null;
  type: string;
  currentValue: string | boolean;
  options?: (SelectValue | SelectGroup)[];
}

/** Answer of session/new, session/load, session/resume and session/options; only session/new names a session. */
export interface SessionResult { sessionId?: string; configOptions?: ConfigOption[] | null }

/** https://agentclientprotocol.com/protocol/v1/prompt-turn#stop-reasons */
export interface PromptResult { stopReason: string }

export type ToolCallContent =
  | { type: "content"; content: ContentBlock }
  | { type: "diff"; path: string; oldText?: string | null; newText: string }
  | { type: "terminal"; terminalId: string };

/** https://agentclientprotocol.com/protocol/v1/tool-calls; every field but the id is optional in an update. */
export interface ToolCallPatch {
  toolCallId: string;
  title?: string | null;
  kind?: string | null;
  status?: string | null;
  content?: ToolCallContent[] | null;
  locations?: { path: string; line?: number | null }[] | null;
  rawInput?: unknown;
  rawOutput?: unknown;
}

/** https://agentclientprotocol.com/protocol/v1/prompt-turn#session-updates; variants Companion does not show are ignored. */
export type SessionUpdate =
  | { sessionUpdate: "agent_message_chunk" | "agent_thought_chunk"; content: ContentBlock; messageId?: string | null }
  | ({ sessionUpdate: "tool_call" | "tool_call_update" } & ToolCallPatch)
  | { sessionUpdate: "user_message_chunk" | "plan" | "usage_update" | "available_commands_update" | "current_mode_update" | "config_option_update" | "session_info_update" };

/** https://agentclientprotocol.com/protocol/v1/tool-calls#requesting-permission */
export interface PermissionOption { optionId: string; name: string; kind: string }
export interface PermissionRequest { sessionId: string; toolCall: ToolCallPatch; options: PermissionOption[] }
export type PermissionOutcome = { outcome: "cancelled" } | { outcome: "selected"; optionId: string };
