import type { PluginSettings, ChatMessage } from "../types";
import { errorMessage } from "../records";
import { excludeSessions, type HostSession, type SessionReader } from "./sessions";
import { ingestSession, ingestConversation, type PersistDeps } from "./ingest";
import { splitRecorded, renderRecordedSection } from "./record";
import { selectDigests, buildConsolidationPrompt, parseConsolidation, renderMemoryNote, MEMORY_NOTE_BASENAME, type DigestSource } from "./consolidate";

export interface MemoryControllerDeps {
  settings: () => PluginSettings;
  isMobile: boolean;

  ingestApp: PersistDeps["app"];
  vaultBasePath: () => string | null;

  vault: {
    markdownFilesUnder(prefix: string): Array<{ path: string; mtime: number }>;
    readContent(path: string): Promise<string | null>;
    writeContent(path: string, content: string): Promise<void>;
  };

  router: () => {
    complete(role: string, opts: Record<string, unknown>): Promise<{ text: string; provider: { label: string } }>;
  };

  excludedSessionIds: () => string[];
  getActiveConversation: () => { id?: string; createdAt: number; updatedAt: number } | null;

  /** The hosts selected in settings; a host's sessions are reached only through `open`. */
  sessionHosts: () => Array<{ label: string; open: (vaultPath: string) => Promise<SessionReader> }>;

  notice: (msg: string, timeout?: number) => void;
  refreshMemoryView: () => Promise<void>;
  openFile: (path: string) => Promise<void>;
  openSessionPicker: (sessions: HostSession[], onPick: (s: HostSession) => void) => void;

  normalizePath: (path: string) => string;
}

export class MemoryController {
  constructor(private readonly deps: MemoryControllerDeps) {}

  /** This vault's sessions from every selected host, newest first. A host that cannot be read is named and skipped. */
  async listVaultSessions(): Promise<HostSession[]> {
    const base = this.deps.vaultBasePath();
    if (!base || this.deps.isMobile) return [];
    const found = await Promise.all(this.deps.sessionHosts().map(async ({ label, open }): Promise<HostSession[]> => {
      try {
        const reader = await open(base);
        const sessions = await reader.list(base, (warning) => this.deps.notice(warning, 8000));
        return sessions.map((session) => ({ ...session, host: label, digest: () => reader.read(session) }));
      } catch (e) {
        console.error(`[Claude Companion] reading ${label} sessions failed`, e);
        this.deps.notice(`Could not read ${label} sessions: ${errorMessage(e)}`);
        return [];
      }
    }));
    return excludeSessions(found.flat().sort((a, b) => b.mtimeMs - a.mtimeMs), this.deps.excludedSessionIds());
  }

  private noSessionsMessage(): string {
    const labels = this.deps.sessionHosts().map((host) => host.label);
    if (labels.length === 0) return "No agent is selected for session import. Choose one under Session memory in Companion settings.";
    return `No ${labels.join(" or ")} sessions found for this vault. Run the agent from this vault's folder, then capture.`;
  }

  async openSessionPicker(): Promise<void> {
    if (!this.deps.settings().memoryEnabled) {
      this.deps.notice("Session memory is disabled in settings.");
      return;
    }
    const sessions = await this.listVaultSessions();
    if (sessions.length === 0) {
      this.deps.notice(this.noSessionsMessage(), 8000);
      return;
    }
    this.deps.openSessionPicker(sessions, (session) => {
      void this.captureSession(session);
    });
  }

  async captureSession(session: HostSession): Promise<void> {
    try {
      const res = await ingestSession(this.ingestDeps(), session);
      this.deps.notice(`Captured session · ${res.redactions} secret${res.redactions === 1 ? "" : "s"} redacted`);
      await this.deps.refreshMemoryView();
      await this.deps.openFile(res.file.path);
      if (this.deps.settings().memoryAutoConsolidate) void this.consolidateMemory({ quiet: true });
    } catch (e) {
      console.error("[Claude Companion] session capture failed", e);
      this.deps.notice("Session capture failed — see console.");
    }
  }

  async consolidateMemory(opts?: { quiet?: boolean }): Promise<void> {
    const s = this.deps.settings();
    if (!s.memoryEnabled) {
      this.deps.notice("Turn on session memory in Companion settings first.");
      return;
    }
    const folder = this.deps.normalizePath(s.memoryFolder);
    const files = this.deps.vault.markdownFilesUnder(folder);
    const sources: DigestSource[] = [];
    for (const f of files) {
      const content = await this.deps.vault.readContent(f.path);
      if (content !== null) sources.push({ path: f.path, mtime: f.mtime, content });
    }
    const digests = selectDigests(sources);

    const memoryPath = this.deps.normalizePath(`${folder}/${MEMORY_NOTE_BASENAME}.md`);
    const existing = await this.deps.vault.readContent(memoryPath);
    const { body: existingBody, recorded } = existing === null ? { body: null, recorded: [] as string[] } : splitRecorded(existing);
    if (digests.length === 0 && recorded.length === 0) {
      if (!opts?.quiet) this.deps.notice("No session digests to consolidate yet — capture a session first.");
      return;
    }

    if (!opts?.quiet) {
      this.deps.notice(digests.length === 0
        ? `Consolidating ${recorded.length} recorded fact${recorded.length === 1 ? "" : "s"}…`
        : `Consolidating ${digests.length} session digest${digests.length === 1 ? "" : "s"}…`);
    }
    try {
      const { text: raw, provider } = await this.deps.router().complete("utility", {
        system: "You maintain concise, factual memory notes. Output markdown only.",
        user: buildConsolidationPrompt(existingBody, digests.map((d) => d.content), recorded),
        maxTokens: 4000,
        temperature: 0.2,
      });
      const merged = splitRecorded(parseConsolidation(raw)).body.trimEnd();
      const current = await this.deps.vault.readContent(memoryPath);
      const late = current === null ? [] : splitRecorded(current).recorded.filter((l) => !recorded.includes(l));
      const body = late.length > 0 ? `${merged}\n\n${renderRecordedSection(late)}` : merged;
      const note = renderMemoryNote(body, {
        updated: new Date().toISOString().slice(0, 10),
        digestCount: digests.length,
        baseTags: [...s.memoryBaseTags, "memory"],
      });
      await this.deps.vault.writeContent(memoryPath, note);
      this.deps.notice(`Memory consolidated → ${MEMORY_NOTE_BASENAME} (via ${provider.label}).`);
    } catch (e) {
      console.error("[Claude Companion] memory consolidation failed", e);
      if (!opts?.quiet) this.deps.notice(`Memory consolidation failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  async captureLatestSession(): Promise<void> {
    const sessions = await this.listVaultSessions();
    if (sessions.length === 0) {
      this.deps.notice(this.noSessionsMessage());
      return;
    }
    const latest = sessions[0];
    if (!latest) return;
    await this.captureSession(latest);
  }

  async captureConversation(messages: ChatMessage[]): Promise<void> {
    if (!this.deps.settings().memoryEnabled || messages.length === 0) return;
    const conv = this.deps.getActiveConversation();
    try {
      const meta = {
        ...(conv?.id !== undefined ? { sessionId: String(conv.id) } : {}),
        model: this.deps.settings().model,
        ...(conv ? { startedAt: new Date(conv.createdAt).toISOString(), endedAt: new Date(conv.updatedAt).toISOString() } : {}),
      };
      const res = await ingestConversation(
        { app: this.deps.ingestApp, folder: this.deps.settings().memoryFolder, baseTags: this.deps.settings().memoryBaseTags },
        messages,
        meta,
      );
      this.deps.notice(`Conversation captured to memory · ${res.redactions} secret${res.redactions === 1 ? "" : "s"} redacted`);
      await this.deps.refreshMemoryView();
    } catch (e) {
      console.error("[Claude Companion] conversation capture failed", e);
      this.deps.notice("Couldn't capture this conversation to memory — see console.");
    }
  }

  async reingestSession(sessionId: string): Promise<void> {
    const sessions = await this.listVaultSessions();
    const match = sessions.find((s) => (s.sessionId ?? s.id) === sessionId);
    if (!match) {
      this.deps.notice("Original session not found. Its agent must be selected under Session memory in Companion settings.");
      return;
    }
    await this.captureSession(match);
  }

  private ingestDeps(): PersistDeps {
    return {
      app: this.deps.ingestApp,
      folder: this.deps.settings().memoryFolder,
      baseTags: this.deps.settings().memoryBaseTags,
    };
  }
}
