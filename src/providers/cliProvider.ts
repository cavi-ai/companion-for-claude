// Provider shell for a CLI chat backend (Claude Code, Codex, OpenCode): credentials and the settings Test button. Streaming lives in cli/session.ts.

import type { CompletionRequest, Provider, ProviderStatus } from "./types";
import type { StreamHandlers } from "../types";
import type { CliRuntime } from "../cli/runtime";
import type { CliBackend } from "../cli/backends/types";
import type { CliChild } from "../cli/session";
import { runCliCompletion } from "../cli/completion";
import { cliNotReadyText, cliReadyText } from "../cli/notReady";
import type { CliModel } from "../cli/modelDiscovery";
import { systemWithSchema } from "./schemaPrompt";
import { distinctModels } from "./localModels";

export interface CliProbe {
  executable: string;
  version: string;
  loggedIn: boolean;
  method: string;
  problem?: string;
}

export class CliProvider implements Provider {
  readonly id: "claude-cli" | "codex-cli" | "opencode-cli" | "agy-cli" | "acp-cli";
  readonly label: string;
  readonly supportsTools = true;
  private cached: CliProbe | null = null;
  private modelCache: { models: CliModel[]; at: number } | null = null;
  private modelDiscovery: Promise<CliModel[]> | null = null;
  private statusCheck: Promise<ProviderStatus> | null = null;

  private readonly active = new Set<CliChild>();

  /** The command line the cached results came from; a changed command drops them. */
  private checkedCommand: string | undefined;

  constructor(readonly backend: CliBackend, private readonly runtime: CliRuntime | null, private readonly cwd?: () => string | null) {
    this.id = backend.id;
    this.label = backend.label;
  }

  available(): boolean {
    return this.runtime !== null;
  }

  private dropStaleResults(): void {
    const command = this.backend.protocol?.commandLine();
    if (command === this.checkedCommand) return;
    this.checkedCommand = command;
    this.cached = null;
    this.modelCache = null;
  }

  hasCredentials(): boolean {
    this.dropStaleResults();
    return this.cached?.loggedIn === true;
  }

  executable(): string | null {
    this.dropStaleResults();
    return this.cached?.loggedIn ? this.cached.executable : null;
  }

  probe(): CliProbe | null {
    this.dropStaleResults();
    return this.cached;
  }

  private notFoundMessage(): string {
    if (this.backend.protocol && !this.backend.binary) return cliNotReadyText(this.backend, null);
    return `${this.label} not found. Install it, then ${this.backend.signInHint}.`;
  }

  private notReadyMessage(): string {
    return cliNotReadyText(this.backend, this.cached);
  }

  private desktopOnlyMessage(): string {
    return `${this.label} runs on desktop only.`;
  }

  refresh(): Promise<ProviderStatus> {
    if (!this.statusCheck) this.statusCheck = this.refreshStatus().finally(() => { this.statusCheck = null; });
    return this.statusCheck;
  }

  private async refreshStatus(): Promise<ProviderStatus> {
    if (!this.runtime) return { ok: false, detail: this.desktopOnlyMessage() };
    this.dropStaleResults();
    if (this.backend.protocol && !this.backend.binary) return { ok: false, detail: this.notFoundMessage() };
    const command = this.checkedCommand;
    const found = await this.runtime.find(this.backend);
    if (!found) {
      this.cached = null;
      return { ok: false, detail: this.notFoundMessage() };
    }
    const auth = await this.runtime.probe(this.backend, found.executable);
    if (this.backend.protocol?.commandLine() !== command) return { ok: false, detail: `The ${this.label} command changed while it was checked. Check it again.` };
    this.cached = { ...found, ...auth };
    if (!auth.loggedIn) return { ok: false, detail: this.notReadyMessage() };
    return { ok: true, detail: cliReadyText(this.backend, this.cached) };
  }

  test(): Promise<ProviderStatus> {
    return this.refresh();
  }

  /** Shared by settings and chat pickers; concurrent renders share one discovery process. */
  listModels(refresh = false): Promise<CliModel[]> {
    if (!this.runtime?.listModels) return Promise.resolve([]);
    this.dropStaleResults();
    if (this.backend.protocol && !this.backend.binary) return Promise.resolve([]);
    const command = this.checkedCommand;
    if (this.modelDiscovery) return this.modelDiscovery;
    if (!refresh && this.modelCache && Date.now() - this.modelCache.at < 60_000) return Promise.resolve(this.modelCache.models);
    const runtime = this.runtime;
    this.modelDiscovery = (async () => {
      const found = await runtime.find(this.backend);
      if (!found) throw new Error(this.notFoundMessage());
      const models = distinctModels(await runtime.listModels!(this.backend, found.executable));
      if (this.backend.protocol?.commandLine() === command) this.modelCache = { models, at: Date.now() };
      return models;
    })().finally(() => { this.modelDiscovery = null; });
    return this.modelDiscovery;
  }

  modelLabel(id: string): string {
    return this.modelCache?.models.find((model) => model.id === id)?.label ?? (id || `${this.label} default`);
  }

  cancelAll(): void {
    for (const child of [...this.active]) child.kill("SIGTERM");
    this.active.clear();
  }

  private async run(req: CompletionRequest, onText?: (delta: string) => void): Promise<string> {
    const runtime = this.runtime;
    if (!runtime) throw new Error(this.desktopOnlyMessage());
    if (this.executable() === null) await this.refresh();
    const exe = this.executable();
    if (exe === null) throw new Error(this.cached === null ? this.notFoundMessage() : this.notReadyMessage());
    const cwd = this.cwd?.() ?? null;
    if (cwd === null) throw new Error(this.desktopOnlyMessage());
    return runCliCompletion({
      backend: this.backend,
      spawn: (argv, env) => {
        const child = runtime.spawn(exe, argv, cwd, env);
        this.active.add(child);
        child.on("exit", () => this.active.delete(child));
        return child;
      },
      writeSystemPromptFile: (t) => runtime.writeSystemPromptFile(t),
      removeFile: (p) => runtime.removeFile(p),
    }, { ...req, system: systemWithSchema(req) }, cwd, onText);
  }

  async stream(req: CompletionRequest, handlers: StreamHandlers): Promise<void> {
    try {
      const full = await this.run(req, handlers.onText);
      handlers.onDone?.(full);
    } catch (e) {
      handlers.onError?.(e instanceof Error ? e : new Error(String(e)));
    }
  }

  complete(req: CompletionRequest): Promise<string> {
    return this.run(req);
  }
}
