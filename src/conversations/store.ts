import { currentCitationTargets } from "../chat/provenance";
// Pure (Obsidian-free) conversation store. Holds saved chats so they survive
// app restarts and can be resumed from a session list. All functions are
// immutable and side-effect-free — the plugin owns persistence and supplies
// ids/timestamps so this stays unit-testable.

import type { ChatMessage } from "../types";
import type { ApiMessage, ContentBlock } from "../providers/types";
import { savedRefusal } from "../providers/refusal";
import type { ProposedEdit } from "../edit/diff";
import { currentSourceReferences, currentTurnContext } from "../chat/turnSources";

export interface RecoverableEditProposal {
  path: string;
  edits: ProposedEdit[];
  description?: string;
  proposedAt: number;
}

export interface Conversation {
  id: string;
  title: string;
  /** Epoch ms. */
  createdAt: number;
  /** Epoch ms; conversations are ordered by this, most-recent first. */
  updatedAt: number;
  messages: ChatMessage[];
  /** The Claude Code --session-id this chat runs under; memory ingest skips it. */
  cliSessionId?: string;
  cliSessionScope?: string;
  /** Earlier Claude Code session ids of this chat; memory ingest skips them too. */
  cliSessionHistory?: string[];
  /** Durable receipt for the one turn that has not reached a persisted success. */
  activeTurn?: ChatTurnReceipt;
  /** Last unaccepted edit proposal, retained so review can be reopened after interruption. */
  lastEditProposal?: RecoverableEditProposal;
  /** The chat project (note path or research Project.md path) this conversation is scoped to. */
  projectId?: string;
  /** Epoch ms; archived chats leave the default list and are exempt from pruning. */
  archivedAt?: number;
  /** Vault path of the distilled summary note for this chat. */
  distilledNote?: string;
  /** Id of the conversation this one was forked from. */
  forkedFrom?: string;
}

export type ChatTurnState = "running" | "interrupted" | "failed" | "capped";
export type ChatTurnMode = "ask" | "plan" | "act";

export interface ChatTurnReceipt {
  id: string;
  state: ChatTurnState;
  backend: string;
  model: string;
  mode: ChatTurnMode;
  userMessageIndex: number;
  createdAt: number;
  updatedAt: number;
  cliSessionId?: string;
  cliSessionScope?: string;
  error?: string;
  /** Handoff packet from a capped turn — injected into the continuation prompt. */
  handoff?: string;
  /** How many continuations preceded this turn; bounds auto-continue chains. */
  continuationDepth?: number;
  /** The saved exchange remains authoritative until this replacement succeeds. */
  regenerating?: boolean;
  /** Context sent by the replacement, separate from the retained answer's sources. */
  contextSources?: string[];
}

export interface ConversationState {
  /** Most-recently-updated first. */
  conversations: Conversation[];
  activeId: string | null;
}

const UNTITLED = "New conversation";

export function emptyState(): ConversationState {
  return { conversations: [], activeId: null };
}

/** Derive a human title from the first user message (or fall back). */
export function deriveTitle(messages: ChatMessage[]): string {
  const firstUser = messages.find((m) => m.role === "user" && m.content.trim().length > 0);
  if (!firstUser) return UNTITLED;
  const line = firstUser.content.split("\n").find((l) => l.trim().length > 0) ?? "";
  const cleaned = line
    .replace(/^#+\s*/, "") // strip markdown heading marks
    .replace(/[*_`>]/g, "") // strip light markdown emphasis
    .trim();
  if (cleaned.length === 0) return UNTITLED;
  return cleaned.length > 60 ? `${cleaned.slice(0, 60).trimEnd()}…` : cleaned;
}

export function newConversation(id: string, now: number): Conversation {
  return { id, title: UNTITLED, createdAt: now, updatedAt: now, messages: [] };
}

export function compactMessages(messages: ChatMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (const message of messages) {
    const prev = out[out.length - 1];
    if (prev?.role === "assistant" && message.role === "assistant") continue;
    const { citationTargets: rawTargets, refusal: rawRefusal, ...rest } = message;
    const refusal = message.role === "assistant" ? savedRefusal(rawRefusal) : undefined;
    const citationTargets = currentCitationTargets(rawTargets);
    out.push({ ...rest, ...(refusal ? { refusal } : {}), ...(citationTargets ? { citationTargets } : {}), ...(Array.isArray(message.media) ? { media: currentSourceReferences(message.media) } : {}), ...(message.contextAttachments ? { contextAttachments: currentTurnContext(message.contextAttachments) } : {}) });
  }
  return out;
}

/**
 * Elide artifact bodies from OLDER assistant turns before sending history to
 * the API. A full ```claude-html block in history is a 200-line few-shot
 * example saying "respond with artifacts" — one artifact makes every later
 * turn an artifact. The LATEST assistant turn stays intact so "change the
 * artifact" follow-ups still have something to edit. Display/persistence keep
 * the full content; this shapes only the API payload.
 */
export function compactArtifactsInHistory(messages: ChatMessage[]): ChatMessage[] {
  let lastAssistant = -1;
  messages.forEach((m, i) => {
    if (m.role === "assistant") lastAssistant = i;
  });
  return messages.map((m, i) => {
    if (m.role !== "assistant" || i === lastAssistant) return m;
    if (!/```(?:claude-html|codex-html)\b[\s\S]*?```/.test(m.content)) return m;
    return {
      ...m,
      content: m.content.replace(/```(?:claude-html|codex-html)\b[\s\S]*?```/g, "```claude-html\n[artifact content omitted from history]\n```"),
    };
  });
}

/**
 * The messages a later request may carry. An interrupted exchange is left out, and so is a declined
 * turn with its question: a request that still holds one is usually declined again.
 */
export function contextMessages(messages: readonly ChatMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (const message of messages) {
    if (message.contextExcluded) continue;
    if (message.role === "assistant" && message.refusal) {
      while (out.at(-1)?.role === "user") out.pop();
      continue;
    }
    out.push(message);
  }
  return out;
}

/**
 * Coalesce a message list into strictly alternating roles for the Anthropic
 * Messages API, merging consecutive same-role messages (the API 400s on two in
 * a row). Guards the case where a failed turn left a trailing `user` message and
 * the next send appended another `user` message. This is also the wire boundary:
 * the result carries `role` + `content` only.
 */
export function toApiMessages(messages: ChatMessage[], projectContent: (message: ChatMessage) => ApiMessage["content"] = message => message.content): ApiMessage[] {
  const out: ApiMessage[] = [];
  for (const m of contextMessages(messages)) {
    const content = projectContent(m);
    const prev = out[out.length - 1];
    if (prev && prev.role === m.role) prev.content = mergeApiContent(prev.content, content);
    else out.push({ role: m.role, content });
  }
  return out;
}

function mergeApiContent(left: ApiMessage["content"], right: ApiMessage["content"]): ApiMessage["content"] {
  if (typeof left === "string" && typeof right === "string") return `${left}\n\n${right}`;
  const a: ContentBlock[] = typeof left === "string" ? [{ type: "text", text: left }] : [...left];
  const b: ContentBlock[] = typeof right === "string" ? [{ type: "text", text: right }] : [...right];
  const tail = a.at(-1), head = b[0];
  if (tail?.type === "text" && head?.type === "text") {
    a[a.length - 1] = { type: "text", text: `${tail.text}\n\n${head.text}` };
    b.shift();
  }
  return [...a, ...b];
}

/**
 * Return a copy of `convo` updated with the given messages and timestamp.
 * Re-derives the title while it is still untitled so the first real exchange
 * names the session.
 */
export function touch(convo: Conversation, messages: ChatMessage[], now: number): Conversation {
  const cloned = compactMessages(messages);
  const title = convo.title === UNTITLED ? deriveTitle(cloned) : convo.title;
  return { ...convo, messages: cloned, title, updatedAt: now };
}

/**
 * Insert or replace `convo`, keep the list ordered by recency, and prune the
 * unarchived conversations to `maxKeep` (`<= 0` means unbounded; archived
 * conversations are never pruned). Leaves `state.activeId` untouched
 * unless it was pruned out, in which case it falls back to the first kept
 * conversation. The active conversation changes only through `setActive` —
 * saving a conversation, even a background tab's turn, must never steal the
 * slot the user is looking at.
 */
export function saveConversation(state: ConversationState, convo: Conversation, maxKeep: number): ConversationState {
  const others = state.conversations.filter((c) => c.id !== convo.id);
  const merged = [convo, ...others].sort((a, b) => b.updatedAt - a.updatedAt);
  const keptLive = merged.filter((c) => c.archivedAt === undefined);
  const dropped = new Set(maxKeep > 0 ? keptLive.slice(maxKeep).map((c) => c.id) : []);
  const kept = merged.filter((c) => !dropped.has(c.id));
  const activeId = state.activeId !== null && kept.some((c) => c.id === state.activeId) ? state.activeId : kept[0]?.id ?? null;
  return { conversations: kept, activeId };
}

/** Store the submitted messages and running receipt before execution starts. */
export function startConversationTurn(
  state: ConversationState,
  conversationId: string,
  messages: ChatMessage[],
  receipt: ChatTurnReceipt,
  maxKeep: number,
): ConversationState {
  const base = state.conversations.find((conversation) => conversation.id === conversationId)
    ?? newConversation(conversationId, receipt.createdAt);
  return saveConversation(state, { ...touch(base, receipt.regenerating ? base.messages : messages, receipt.updatedAt), activeTurn: { ...receipt } }, maxKeep);
}

export function settleConversationTurn(
  state: ConversationState,
  conversationId: string,
  turnId: string,
  turnState: Exclude<ChatTurnState, "running">,
  now: number,
  error?: string,
  handoff?: string,
): ConversationState {
  const conversation = state.conversations.find((entry) => entry.id === conversationId);
  if (!conversation?.activeTurn || conversation.activeTurn.id !== turnId) return state;
  const activeTurn: ChatTurnReceipt = {
    ...conversation.activeTurn,
    state: turnState,
    updatedAt: now,
    ...(error ? { error: error.slice(0, 500) } : {}),
    ...(handoff ? { handoff } : {}),
  };
  return saveConversation(state, { ...conversation, activeTurn, updatedAt: now }, 0);
}

/** Preserve an interrupted exchange in Chat while excluding it from future model context. */
export function excludeTurnMessages(state: ConversationState, conversationId: string, turnId: string): ConversationState {
  const conversation = state.conversations.find((entry) => entry.id === conversationId);
  if (!conversation?.activeTurn || conversation.activeTurn.id !== turnId) return state;
  if (conversation.activeTurn.regenerating) return state;
  const start = conversation.activeTurn.userMessageIndex;
  const messages = conversation.messages.map((message, index) => index >= start ? { ...message, contextExcluded: true } : message);
  return saveConversation(state, { ...conversation, messages }, 0);
}

export function clearConversationTurn(state: ConversationState, conversationId: string, turnId: string, now: number): ConversationState {
  const conversation = state.conversations.find((entry) => entry.id === conversationId);
  if (!conversation?.activeTurn || conversation.activeTurn.id !== turnId) return state;
  const updated = { ...conversation, updatedAt: now };
  delete updated.activeTurn;
  return saveConversation(state, updated, 0);
}

export function deleteConversation(state: ConversationState, id: string): ConversationState {
  const conversations = state.conversations.filter((c) => c.id !== id);
  const activeId = state.activeId === id ? (conversations[0]?.id ?? null) : state.activeId;
  return { conversations, activeId };
}

export function renameConversation(state: ConversationState, id: string, title: string): ConversationState {
  const trimmed = title.trim() || UNTITLED;
  return {
    ...state,
    conversations: state.conversations.map((c) => (c.id === id ? { ...c, title: trimmed } : c)),
  };
}

function mapConversation(state: ConversationState, id: string, update: (c: Conversation) => Conversation): ConversationState {
  return { ...state, conversations: state.conversations.map((c) => (c.id === id ? update(c) : c)) };
}

export function archiveConversation(state: ConversationState, id: string, now: number): ConversationState {
  return mapConversation(state, id, (c) => ({ ...c, archivedAt: now }));
}

export function unarchiveConversation(state: ConversationState, id: string): ConversationState {
  return mapConversation(state, id, (c) => {
    const { archivedAt: _archivedAt, ...rest } = c;
    return rest;
  });
}

export function setDistilledNote(state: ConversationState, id: string, path: string): ConversationState {
  return mapConversation(state, id, (c) => ({ ...c, distilledNote: path }));
}

/** Copy a chat's visible history into a new conversation; turn, CLI, archive, and distill state stay behind. */
export function forkConversation(
  state: ConversationState,
  id: string,
  newId: string,
  now: number,
): { state: ConversationState; fork: Conversation } {
  const source = state.conversations.find((c) => c.id === id);
  if (!source) throw new Error(`Conversation not found: ${id}`);
  const fork: Conversation = {
    id: newId,
    title: `Fork of ${source.title}`,
    createdAt: now,
    updatedAt: now,
    messages: source.messages.filter((m) => !m.contextExcluded).map((m) => ({ ...m })),
    forkedFrom: id,
    ...(source.projectId !== undefined ? { projectId: source.projectId } : {}),
  };
  return { state: saveConversation(state, fork, 0), fork };
}

export function seededConversation(id: string, now: number, title: string, seed: ChatMessage, projectId?: string): Conversation {
  return { id, title, createdAt: now, updatedAt: now, messages: [{ ...seed }], ...(projectId !== undefined ? { projectId } : {}) };
}

export function getActive(state: ConversationState): Conversation | null {
  if (!state.activeId) return null;
  return state.conversations.find((c) => c.id === state.activeId) ?? null;
}

export function setActive(state: ConversationState, id: string | null): ConversationState {
  if (id !== null && !state.conversations.some((c) => c.id === id)) return state;
  return { ...state, activeId: id };
}

/** Coerce loosely-typed persisted JSON back into a valid state. */
export function fromPersisted(raw: unknown): ConversationState {
  if (!raw || typeof raw !== "object") return emptyState();
  const o = raw as { conversations?: unknown; activeId?: unknown };
  const conversations = Array.isArray(o.conversations)
    ? o.conversations.filter(isConversation).map((c) => {
        const { activeTurn: rawTurn, projectId: rawProjectId, lastEditProposal: rawProposal, archivedAt: rawArchivedAt, distilledNote: rawNote, forkedFrom: rawForked, ...conversation } = c;
        const activeTurn = normalizeTurnReceipt(rawTurn);
        const lastEditProposal = normalizeEditProposal(rawProposal);
        const projectId = typeof rawProjectId === "string" && rawProjectId.length > 0 ? rawProjectId : undefined;
        return {
          ...conversation,
          messages: compactMessages(c.messages),
          ...(projectId !== undefined ? { projectId } : {}),
          ...(typeof rawArchivedAt === "number" && Number.isFinite(rawArchivedAt) ? { archivedAt: rawArchivedAt } : {}),
          ...(typeof rawNote === "string" && rawNote.length > 0 ? { distilledNote: rawNote } : {}),
          ...(typeof rawForked === "string" && rawForked.length > 0 ? { forkedFrom: rawForked } : {}),
          ...(lastEditProposal ? { lastEditProposal } : {}),
          ...(activeTurn ? { activeTurn: activeTurn.state === "running"
            ? { ...activeTurn, state: "interrupted" as const }
            : activeTurn } : {}),
        };
      })
    : [];
  conversations.sort((a, b) => b.updatedAt - a.updatedAt);
  const activeId = typeof o.activeId === "string" && conversations.some((c) => c.id === o.activeId) ? o.activeId : conversations[0]?.id ?? null;
  return { conversations, activeId };
}

const TURN_STATES = new Set<ChatTurnState>(["running", "interrupted", "failed", "capped"]);

function normalizeEditProposal(value: unknown): RecoverableEditProposal | undefined {
  if (!value || typeof value !== "object") return undefined;
  const proposal = value as Partial<RecoverableEditProposal>;
  if (typeof proposal.path !== "string" || !proposal.path || !Array.isArray(proposal.edits) || proposal.edits.length === 0 || proposal.edits.length > 20 || typeof proposal.proposedAt !== "number" || !Number.isFinite(proposal.proposedAt)) return undefined;
  if (!proposal.edits.every((edit) => edit && typeof edit.old_str === "string" && edit.old_str.length > 0 && typeof edit.new_str === "string")) return undefined;
  return { path: proposal.path, edits: proposal.edits.map((edit) => ({ old_str: edit.old_str, new_str: edit.new_str })), proposedAt: proposal.proposedAt, ...(typeof proposal.description === "string" ? { description: proposal.description } : {}) };
}
const TURN_MODES = new Set<ChatTurnMode>(["ask", "plan", "act"]);

function normalizeTurnReceipt(value: unknown): ChatTurnReceipt | undefined {
  if (!value || typeof value !== "object") return undefined;
  const receipt = value as Partial<ChatTurnReceipt>;
  const userMessageIndex = receipt.userMessageIndex;
  if (
    typeof receipt.id !== "string" || receipt.id.length === 0
    || typeof receipt.state !== "string" || !TURN_STATES.has(receipt.state)
    || typeof receipt.backend !== "string" || receipt.backend.length === 0
    || typeof receipt.model !== "string" || receipt.model.length === 0
    || typeof receipt.mode !== "string" || !TURN_MODES.has(receipt.mode)
    || typeof userMessageIndex !== "number" || !Number.isInteger(userMessageIndex) || userMessageIndex < 0
    || typeof receipt.createdAt !== "number" || !Number.isFinite(receipt.createdAt)
    || typeof receipt.updatedAt !== "number" || !Number.isFinite(receipt.updatedAt)
  ) return undefined;
  return {
    id: receipt.id,
    state: receipt.state,
    backend: receipt.backend,
    model: receipt.model,
    mode: receipt.mode,
    userMessageIndex,
    createdAt: receipt.createdAt,
    updatedAt: receipt.updatedAt,
    ...(typeof receipt.cliSessionId === "string" ? { cliSessionId: receipt.cliSessionId } : {}),
    ...(typeof receipt.cliSessionScope === "string" ? { cliSessionScope: receipt.cliSessionScope } : {}),
    ...(typeof receipt.error === "string" ? { error: receipt.error.slice(0, 500) } : {}),
    ...(typeof receipt.handoff === "string" && receipt.handoff.length > 0 ? { handoff: receipt.handoff.slice(0, 1500) } : {}),
    ...(typeof receipt.continuationDepth === "number" && Number.isInteger(receipt.continuationDepth) && receipt.continuationDepth > 0 ? { continuationDepth: receipt.continuationDepth } : {}),
    ...(receipt.regenerating === true ? { regenerating: true } : {}),
    ...(Array.isArray(receipt.contextSources) && receipt.contextSources.every((source) => typeof source === "string") ? { contextSources: [...receipt.contextSources] } : {}),
  };
}

/** Compact relative time for the history list: "just now", "5m ago", "2d ago", or a date. */
export function relativeTime(epochMs: number, now: number = Date.now()): string {
  const s = Math.max(0, Math.floor((now - epochMs) / 1000));
  if (s < 45) return "just now";
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  if (d < 7) return `${d}d ago`;
  return new Date(epochMs).toISOString().slice(0, 10);
}

function isConversation(v: unknown): v is Conversation {
  if (!v || typeof v !== "object") return false;
  const c = v as Partial<Conversation>;
  return (
    typeof c.id === "string" &&
    typeof c.title === "string" &&
    typeof c.createdAt === "number" &&
    typeof c.updatedAt === "number" &&
    Array.isArray(c.messages) &&
    c.messages.every((m) => m && typeof (m).role === "string" && typeof (m).content === "string")
  );
}

/** Persisted history may be hand-edited; anything but a string array counts as none. */
function historyOf(convo: Conversation): string[] {
  return Array.isArray(convo.cliSessionHistory) ? convo.cliSessionHistory.filter((id): id is string => typeof id === "string") : [];
}

export function withCliSession(convo: Conversation, sessionId: string, sessionScope?: string): Conversation {
  const previous = convo.cliSessionId;
  const history = previous !== undefined && previous !== sessionId ? [...historyOf(convo), previous] : historyOf(convo);
  const { cliSessionScope: _scope, ...rest } = convo;
  return { ...rest, cliSessionId: sessionId, ...(sessionScope ? { cliSessionScope: sessionScope } : {}), ...(history.length > 0 ? { cliSessionHistory: history } : {}) };
}

/** Every Claude Code session id this chat has run under, oldest first. */
export function cliSessionIds(convo: Conversation): string[] {
  return [...historyOf(convo), ...(typeof convo.cliSessionId === "string" ? [convo.cliSessionId] : [])];
}

const TRANSCRIPT_HEADER = "Conversation so far (for context; reply only to the newest message):";

/** Prior turns flattened for a fresh Claude Code process, which holds no history yet. */
export function transcriptText(messages: ChatMessage[]): string {
  const included = contextMessages(messages);
  if (included.length === 0) return "";
  const lines = included.map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${m.content}`);
  return [TRANSCRIPT_HEADER, ...lines].join("\n\n");
}
