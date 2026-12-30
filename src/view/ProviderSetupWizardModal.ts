// Guided 3-step Provider Setup Wizard: choose provider, verify/configure with rollback safety, and finish.

import { App, Modal } from "obsidian";
import { cliNotReadyText, cliReadyText } from "../cli/notReady";
import { deviceModelCached } from "../device/models";
import { distinctModels, mergeDetectedModels, ollamaKey } from "../providers/localModels";
import {
  cliModelSettingKey,
  commitSettingsWithRollback,
  connectCliProvider,
  testAndCommitProvider,
  type ProviderSetupControllerDeps,
} from "../onboarding/providerSetupController";
import {
  buildWizardProviderCards,
  CLI_IDS,
  CLI_INSTALL_HINTS,
  CLI_WIZARD_BACKENDS,
  cliProviderOf,
  cliSignInCommand,
  defaultWizardProvider,
  isCliWizardProvider,
  type WizardProviderId,
} from "../onboarding/providerWizard";
import type { ConnectionController } from "../providers/connection";
import type { ProviderRouter, CliBackendId } from "../providers/router";
import type { ProviderStatus } from "../providers/types";
import { sanitizeEndpointForDisplay } from "../providers/endpointPolicy";
import { OllamaProvider } from "../providers/ollama";
import { acpHosts } from "../integrations/hosts";
import { setAcpCommand } from "../settingsItems/actions";
import type { SecretStore } from "../secrets/store";
import type { PluginSettings } from "../types";
import { modelSelection, resolveModelId } from "../claude/models";
import type { ModelCatalogs } from "../models/catalog";
import { CHOOSE_MODEL } from "./chat/modelCatalog";
import { cliModelChoices } from "./cliModelChoices";

export interface ProviderSetupWizardDeps {
  settings(): PluginSettings;
  saveSettings(): Promise<void>;
  router(): ProviderRouter;
  connection(): ConnectionController;
  secrets(): SecretStore;
  modelCatalogs(): ModelCatalogs;
  testAcpCommand(command: string): Promise<ProviderStatus>;
  testCandidate?(candidate: PluginSettings): Promise<ProviderStatus>;
  detectOllamaModels?(host: string): Promise<string[]>;
  refreshViews?(): void;
  openDesktopIntegrations?(): void;
  activateChat?(): void;
  isMobile?(): boolean;
}

interface WizardDrafts {
  step: 1 | 2 | 3;
  selected: WizardProviderId;
  closed: boolean;
  busy: boolean;
  probes: Set<string>;
  apiKey: string;
  oauth: string;
  authMode: PluginSettings["authMode"];
  ollamaHost: string;
  ollamaModel: string;
  epHost: string;
  epModel: string;
  epKey: string;
  deviceModel: string;
  cliModelDraft: Record<string, string>;
  acpCommand: string;
  claudeModels: Record<"claude" | "claude-cli", string>;
  summary: string;
}

const div = (p: HTMLElement, cls: string, attr?: Record<string, string>): HTMLElement =>
  p.createDiv({ cls, ...(attr ? { attr } : {}) });

const fail = (el: HTMLElement, msg: string): void => {
  el.removeClass("is-ok");
  el.addClass("is-err");
  el.setText(msg);
};

function makeBtn(p: HTMLElement, cls: string, text: string, onClick: () => void, aria?: string): HTMLButtonElement {
  const b = p.createEl("button", { cls, text, attr: { type: "button", ...(aria ? { "aria-label": aria } : {}) } });
  b.addEventListener("click", onClick);
  return b;
}

function makeInp(p: HTMLElement, label: string, cls: string, type: string, placeholder: string, val: string, onInput: (v: string) => void): HTMLInputElement {
  const row = div(p, "cc-wizard-field");
  row.createEl("label", { text: label });
  const inp = row.createEl("input", { cls, attr: { type, placeholder, "aria-label": label } });
  inp.value = val;
  inp.addEventListener("input", () => onInput(inp.value));
  return inp;
}

function makeSel(p: HTMLElement, label: string, cls: string, opts: Array<{ id: string; label: string }>, val: string, onChange: (v: string) => void): HTMLSelectElement {
  const row = div(p, "cc-wizard-field");
  row.createEl("label", { text: label });
  const sel = row.createEl("select", { cls, attr: { "aria-label": label } });
  for (const o of opts) sel.createEl("option", { text: o.label, attr: { value: o.id } });
  sel.value = val;
  sel.addEventListener("change", () => onChange(sel.value));
  return sel;
}

export class ProviderSetupWizardModal extends Modal {
  private readonly st: WizardDrafts;

  constructor(app: App, private readonly deps: ProviderSetupWizardDeps) {
    super(app);
    const s = deps.settings();
    const mobile = deps.isMobile?.() ?? false;
    this.st = {
      step: 1,
      selected: defaultWizardProvider(s, deps.router(), mobile),
      closed: false,
      busy: false,
      probes: new Set(),
      apiKey: s.apiKey,
      oauth: s.oauthToken,
      authMode: s.authMode,
      ollamaHost: s.ollamaHost || "http://localhost:11434",
      ollamaModel: s.ollamaModel,
      epHost: s.openaiCompatHost,
      epModel: s.openaiCompatModel,
      epKey: s.openaiCompatKey,
      deviceModel: s.deviceChatModel,
      cliModelDraft: {
        "codex-cli": s.codexModel,
        "agy-cli": s.agyModel,
        "opencode-cli": s.opencodeModel,
        "acp-cli": s.acpModel,
      },
      acpCommand: s.acpCommand,
      claudeModels: { claude: resolveModelId(s.model, s.customModel), "claude-cli": s.claudeCodeModel },
      summary: "",
    };
  }

  override onOpen(): void {
    this.st.closed = false;
    this.modalEl.addClass("cc-provider-wizard-shell");
    this.paint();
    if (this.deps.isMobile?.()) return;
    const router = this.deps.router();
    for (const id of CLI_IDS) {
      const p = cliProviderOf(router, id);
      if (!p || p.hasCredentials() || !p.available?.() || this.st.probes.has(id)) continue;
      this.st.probes.add(id);
      void Promise.resolve(p.refresh?.()).catch(() => undefined).finally(() => {
        this.st.probes.delete(id);
        if (!this.st.closed && this.st.step === 1) this.paint();
      });
    }
  }

  override onClose(): void {
    this.st.closed = true;
    this.modalEl.removeClass("cc-provider-wizard-shell");
    this.contentEl.empty();
  }

  private controllerDeps(): ProviderSetupControllerDeps {
    return {
      settings: () => this.deps.settings(),
      saveSettings: () => this.deps.saveSettings(),
      connection: () => this.deps.connection(),
      secrets: () => this.deps.secrets(),
      ...(this.deps.testCandidate ? { testCandidate: (c) => this.deps.testCandidate!(c) } : {}),
      isDeviceModelCached: (modelId) => deviceModelCached(modelId, window.caches),
    };
  }

  private paint(): void {
    const { st, contentEl } = this;
    if (st.closed) return;
    contentEl.empty();
    contentEl.addClass("cc-provider-wizard");
    this.titleEl.setText(st.step === 3 ? "Companion connected — Step 3 of 3" : `Connect Companion — Step ${st.step} of 3`);

    const stepper = div(contentEl, "cc-wizard-stepper");
    for (const [n, label] of [[1, "1. Choose provider"], [2, "2. Configure & verify"], [3, "3. Ready to chat"]] as const) {
      const pill = stepper.createSpan({ cls: `cc-wizard-step-pill${st.step === n ? " is-active" : st.step > n ? " is-done" : ""}`, text: label });
      if (st.step === n) pill.setAttr("aria-current", "step");
    }

    if (st.step === 1) {
      this.renderStepChoose();
      return;
    }
    if (st.step === 3) {
      this.renderStepDone();
      return;
    }

    const body = div(contentEl, "cc-wizard-body");
    const footer = div(contentEl, "cc-wizard-footer");
    makeBtn(footer, "cc-wizard-back", "Back", () => {
      if (st.busy) return;
      st.step = 1;
      this.paint();
    });

    const ctx: Step2Context = {
      body,
      footer,
      canCommit: () => !st.closed,
      runAction: (statusEl, waiting, work) => this.runStepAction(body, footer, statusEl, waiting, work),
      done: (msg) => {
        st.summary = msg;
        st.step = 3;
        this.deps.refreshViews?.();
        this.paint();
      },
      testAndCommit: async (statusEl, candidateOverrides, backend, summaryMsg) => {
        const res = await testAndCommitProvider(this.controllerDeps(), {
          candidateOverrides,
          backend,
          canCommit: () => !st.closed,
        });
        if (!res.ok) {
          if (!res.aborted && !st.closed) fail(statusEl, res.detail);
          return;
        }
        if (!st.closed) {
          st.summary = summaryMsg;
          st.step = 3;
          this.deps.refreshViews?.();
          this.paint();
        }
      },
    };

    if (isCliWizardProvider(st.selected)) {
      this.renderStepConfigureCli(ctx, st.selected);
    } else if (st.selected === "claude") {
      this.renderStepConfigureClaude(ctx);
    } else if (st.selected === "local") {
      this.renderStepConfigureOllama(ctx);
    } else if (st.selected === "custom") {
      this.renderStepConfigureEndpoint(ctx);
    } else {
      this.renderStepConfigureDevice(ctx);
    }
  }

  private runStepAction(body: HTMLElement, footer: HTMLElement, statusEl: HTMLElement, waiting: string, work: () => Promise<void>): void {
    const { st } = this;
    if (st.busy || st.closed) return;
    const controls = [
      ...body.querySelectorAll<HTMLInputElement>("input"),
      ...body.querySelectorAll<HTMLSelectElement>("select"),
      ...footer.querySelectorAll<HTMLButtonElement>("button"),
    ];
    st.busy = true;
    for (const control of controls) control.disabled = true;
    statusEl.removeClass("is-ok", "is-err");
    statusEl.setText(waiting);
    void work().catch((e: unknown) => {
      if (!st.closed) fail(statusEl, e instanceof Error ? e.message : String(e));
    }).finally(() => {
      st.busy = false;
      if (!st.closed) for (const control of controls) control.disabled = false;
    });
  }

  private renderStepChoose(): void {
    const { st, contentEl, deps } = this;
    const mobile = deps.isMobile?.() ?? false;
    contentEl.createEl("p", {
      cls: "cc-wizard-intro",
      text: mobile ? "Choose how Companion connects on this device." : "Choose a desktop CLI subscription, your own Anthropic API key, or a local model.",
    });
    const grid = div(contentEl, "cc-wizard-provider-grid", { role: "list" });
    for (const c of buildWizardProviderCards(deps.settings(), deps.router(), mobile)) {
      const btn = grid.createEl("button", {
        cls: `cc-wizard-provider-card${st.selected === c.id ? " is-selected" : ""}`,
        attr: { type: "button", "data-provider": c.id, "aria-pressed": String(st.selected === c.id) },
      });
      const head = div(btn, "cc-wizard-card-head");
      head.createSpan({ cls: "cc-wizard-card-title", text: c.label });
      head.createSpan({ cls: `cc-wizard-badge is-${c.badgeState}`, text: c.badgeText });
      div(btn, "cc-wizard-card-sub").setText(c.subtitle);
      div(btn, "cc-wizard-card-detail").setText(c.detail);
      btn.addEventListener("click", () => { st.selected = c.id; st.step = 2; this.paint(); });
    }
    makeBtn(div(contentEl, "cc-wizard-footer"), "mod-cta cc-wizard-next", "Continue", () => { st.step = 2; this.paint(); });
  }

  private renderStepDone(): void {
    const { st, contentEl, deps } = this;
    const body = div(contentEl, "cc-wizard-body");
    const summary = div(body, "cc-wizard-summary", { role: "status" });
    const backend = st.selected;
    const picksModel = backend === "claude" || backend === "claude-cli";
    summary.createEl("h3", { text: picksModel && !st.claudeModels[backend] ? "✓ Connected" : "✓ Connected and ready" });
    summary.createEl("p", { text: st.summary || "Your chat provider is verified and active." });
    const footer = div(contentEl, "cc-wizard-footer");
    if (!(deps.isMobile?.() ?? false) && deps.openDesktopIntegrations) {
      makeBtn(footer, "cc-wizard-desktop-integrations", "Set up desktop & CLI vault tools…", () => { this.close(); deps.openDesktopIntegrations?.(); });
    }
    const start = (): void => { this.close(); deps.refreshViews?.(); deps.activateChat?.(); };
    if (!picksModel) {
      makeBtn(footer, "mod-cta cc-wizard-finish", "Start chatting", start);
      return;
    }
    const finish = makeBtn(footer, "mod-cta cc-wizard-finish", "Start chatting", () => {
      this.runStepAction(body, footer, status, "Saving…", async () => {
        const id = st.claudeModels[backend].trim();
        const { model, customModel, claudeCodeModel } = deps.settings();
        const current = backend === "claude-cli" ? claudeCodeModel : resolveModelId(model, customModel);
        if (id !== current) {
          const patch = backend === "claude-cli"
            ? { claudeCodeModel: id }
            : modelSelection(id, catalog.models().some((listed) => listed.id === id));
          const saved = await commitSettingsWithRollback(this.controllerDeps(), patch);
          if (!saved.ok) { if (!saved.aborted) fail(status, saved.detail); return; }
        }
        start();
      });
    });
    const catalog = deps.modelCatalogs()[backend];
    const pick = (id: string): void => { st.claudeModels[backend] = id; finish.disabled = !id.trim(); };
    const select = makeSel(body, "Model", "cc-wizard-model-select", [], "", (id) => { custom.value = ""; pick(id); });
    const custom = makeInp(body, "Or enter a model id", "cc-wizard-model-input", "text", "Model id", "", (id) => { select.value = ""; pick(id); });
    const status = div(body, "cc-wizard-status", { role: "status" });
    const fill = (): void => {
      select.empty();
      select.createEl("option", { text: `${CHOOSE_MODEL}…`, attr: { value: "" } });
      const chosen = custom.value ? "" : st.claudeModels[backend];
      for (const model of distinctModels([...catalog.models(), { id: chosen, label: catalog.label(chosen) ?? chosen }])) select.createEl("option", { text: model.label, attr: { value: model.id } });
      select.value = chosen;
    };
    fill();
    pick(st.claudeModels[backend]);
    status.setText("Loading models…");
    void catalog.refresh().then(() => {
      if (st.closed || st.step !== 3) return;
      fill();
      status.setText(catalog.models().length ? "" : "The model list could not be loaded. Enter a model id to continue.");
    });
  }

  private renderStepConfigureCli(ctx: Step2Context, id: CliBackendId): void {
    const { st, contentEl, deps } = this;
    const { body, footer, canCommit, runAction, done } = ctx;
    const p = cliProviderOf(deps.router(), id);
    const b = p?.backend ?? CLI_WIZARD_BACKENDS[id];
    const ok = p?.hasCredentials?.() === true;
    const probe = p?.probe?.() ?? null;
    const cmd = cliSignInCommand(b);
    body.createEl("h3", { text: b.label });
    if (b.protocol) this.renderAgentCommand(body);
    const statusEl = div(body, `cc-wizard-status ${ok ? "is-ok" : "is-err"}`, { role: "status" });
    if (ok) {
      statusEl.setText(b.protocol && probe ? `✓ ${cliReadyText(b, probe)}` : probe?.version ? `✓ ${b.label} ${probe.version} is signed in and ready (${probe.executable}).` : `✓ ${b.label} is signed in and ready.`);
      if (id !== "claude-cli") {
        const key = cliModelSettingKey(id);
        const currentVal = st.cliModelDraft[id] ?? deps.settings()[key];
        const sel = makeSel(body, `${b.label} model`, "cc-wizard-model-select", cliModelChoices([], currentVal, b.label), currentVal, (v) => { st.cliModelDraft[id] = v; });
        const catalog = deps.modelCatalogs()[id];
        void catalog.refresh().then(() => {
          if (st.closed || st.step !== 2 || st.selected !== id) return;
          sel.empty();
          const valNow = st.cliModelDraft[id] ?? deps.settings()[key];
          for (const ch of cliModelChoices(catalog.models(), valNow, b.label)) sel.createEl("option", { text: ch.label, attr: { value: ch.id } });
          sel.value = valNow;
        });
      }
    } else if (probe?.problem) {
      statusEl.setText(cliNotReadyText(b, probe));
    } else if (b.protocol) {
      statusEl.setText(probe ? cliNotReadyText(b, probe) : CLI_INSTALL_HINTS[id]);
    } else {
      statusEl.setText(probe ? `${cliNotReadyText(b, probe)} Then click Re-check. Found at ${probe.executable}.` : `${b.label} (${b.binary}) was not found. ${CLI_INSTALL_HINTS[id]}`);
      const box = div(body, "cc-wizard-cmd-box");
      box.createEl("code", { cls: "cc-wizard-cmd-code", text: cmd });
      const copyBtn = makeBtn(box, "cc-wizard-copy-cmd", "Copy command", () => {
        void navigator.clipboard?.writeText?.(cmd);
        copyBtn.setText("Copied");
        window.setTimeout(() => { if (!st.closed && copyBtn.isConnected) copyBtn.setText("Copy command"); }, 1200);
      }, `Copy ${b.label} command`);
    }

    const connectCli = async (): Promise<void> => {
      const controller = this.controllerDeps();
      const candidate = { ...deps.settings(), acpModel: st.cliModelDraft["acp-cli"] ?? deps.settings().acpModel };
      setAcpCommand(candidate, st.acpCommand);
      const res = id === "acp-cli"
        ? await testAndCommitProvider({ ...controller, testCandidate: (draft) => deps.testAcpCommand(draft.acpCommand) }, {
          backend: id,
          candidateOverrides: { acpCommand: candidate.acpCommand, acpModel: candidate.acpModel },
          canCommit,
        })
        : await connectCliProvider(controller, {
          id,
          ...(id !== "claude-cli" ? { draftModel: st.cliModelDraft[id] } : {}),
          canCommit,
        });
      if (!st.closed) {
        if (res.ok) done(`${b.label} connected.`);
        else if (!res.aborted) fail(statusEl, res.detail);
      }
    };

    makeBtn(footer, ok ? "cc-wizard-recheck" : "mod-cta cc-wizard-recheck", "Re-check", () => {
      if (!p) return;
      runAction(statusEl, `Checking ${b.label}…`, async () => {
        if (id === "acp-cli") { await connectCli(); return; }
        const check: ProviderStatus = await p.refresh();
        if (st.closed) return;
        if (p.hasCredentials()) await connectCli();
        else {
          st.busy = false;
          this.paint();
          const cur = contentEl.querySelector<HTMLElement>(".cc-wizard-status");
          if (cur && check?.detail) fail(cur, check.detail);
        }
      });
    });

    if (ok) {
      makeBtn(footer, "mod-cta cc-wizard-connect", `Use ${b.label}`, () => {
        runAction(statusEl, "Connecting…", connectCli);
      });
    }
  }

  private renderAgentCommand(body: HTMLElement): void {
    const { st } = this;
    body.createEl("p", { text: "The agent runs in your vault folder with its own tools and settings. Companion asks you about each action it requests permission for." });
    const input = makeInp(body, "Agent command", "cc-wizard-agent-command", "text", "agent --acp", st.acpCommand, (value) => { st.acpCommand = value; });
    const presets = div(body, "cc-wizard-cmd-box");
    for (const host of acpHosts()) {
      makeBtn(presets, "cc-wizard-agent-preset", host.label, () => {
        if (st.busy) return;
        st.acpCommand = host.acpCommand;
        input.value = host.acpCommand;
      }, `Use the ${host.label} command`);
    }
  }

  private renderStepConfigureClaude(ctx: Step2Context): void {
    const { st, deps } = this;
    const { body, footer, canCommit, runAction, done } = ctx;
    body.createEl("h3", { text: "Claude API" });
    makeSel(body, "Authentication mode", "cc-wizard-auth-mode", [
      { id: "apiKey", label: "API key (recommended)" },
      { id: "oauthToken", label: "Long-term OAuth token (subscription)" },
      { id: "environment", label: "Import from environment" },
    ], st.authMode, (mode) => {
      if (st.busy || (mode !== "apiKey" && mode !== "oauthToken" && mode !== "environment")) return;
      st.authMode = mode;
      this.paint();
    });
    const isOAuth = st.authMode === "oauthToken";
    const isEnvironment = st.authMode === "environment";
    if (isEnvironment) {
      body.createEl("p", { text: "Uses ANTHROPIC_API_KEY or ANTHROPIC_AUTH_TOKEN from Obsidian’s process environment." });
    }
    const inp = isEnvironment ? null : makeInp(body, isOAuth ? "OAuth token" : "Anthropic API key", "cc-wizard-input", "password", isOAuth ? "sk-ant-oat…" : "sk-ant-api…", isOAuth ? st.oauth : st.apiKey, (v) => {
      if (isOAuth) st.oauth = v; else st.apiKey = v;
    });
    const statusEl = div(body, "cc-wizard-status", { role: "status" });
    const submit = (): void => {
      if (st.busy) return;
      const val = inp?.value.trim() ?? "";
      if (inp && !val) { fail(statusEl, isOAuth ? "Enter an OAuth token." : "Enter an API key."); inp.focus(); return; }
      runAction(statusEl, "Verifying…", async () => {
        const credential = isEnvironment ? { authMode: "environment" as const } : isOAuth ? { oauthToken: val } : { apiKey: val };
        const res = await deps.connection().connect({ backend: "claude", canCommit, ...credential });
        if (!st.closed) {
          if (res.ok) done(isEnvironment ? "Claude connected using environment credentials." : isOAuth ? "Claude OAuth token connected." : "Claude API connected.");
          else fail(statusEl, res.detail);
        }
      });
    };
    makeBtn(footer, "mod-cta cc-wizard-connect", "Verify & connect", submit);
    inp?.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); submit(); } });
  }

  private renderStepConfigureOllama(ctx: Step2Context): void {
    const { st, deps } = this;
    const { body, footer, runAction, testAndCommit } = ctx;
    body.createEl("h3", { text: "Ollama (local)" });
    makeInp(body, "Ollama host", "cc-wizard-host-input", "text", "http://localhost:11434", st.ollamaHost, (v) => { st.ollamaHost = v; });
    const modelField = div(body, "cc-wizard-model-field");
    const setModel = (v: string): void => { st.ollamaModel = v; };
    const renderModel = (reported: string[]): void => {
      modelField.empty();
      if (!reported.length) { makeInp(modelField, "Ollama model", "cc-wizard-model-input", "text", "Model ID", st.ollamaModel, setModel); return; }
      const choices = mergeDetectedModels(reported, st.ollamaModel, ollamaKey).map((id) => ({ id, label: id }));
      makeSel(modelField, "Ollama model", "cc-wizard-model-select", st.ollamaModel.trim() ? choices : [{ id: "", label: `${CHOOSE_MODEL}…` }, ...choices], st.ollamaModel.trim(), setModel);
    };
    renderModel([]);
    const statusEl = div(body, "cc-wizard-status", { role: "status" });
    const typedHost = (): string => st.ollamaHost.trim() || "http://localhost:11434";
    makeBtn(footer, "cc-wizard-detect", "Detect models", () => {
      runAction(statusEl, "Detecting Ollama models…", async () => {
        const host = typedHost();
        const models = await (deps.detectOllamaModels?.(host) ?? new OllamaProvider(host, "").listChatModels()).catch((): string[] => []);
        if (st.closed || host !== typedHost()) return;
        renderModel(models);
        if (!models.length) {
          fail(statusEl, "No models detected. Start Ollama (`ollama serve`) and pull a chat model.");
          return;
        }
        statusEl.addClass("is-ok");
        statusEl.setText(`Detected ${models.length} model(s): ${models.join(", ")}`);
      });
    });
    makeBtn(footer, "mod-cta cc-wizard-connect", "Test & connect", () => {
      if (st.busy) return;
      const model = st.ollamaModel.trim();
      if (!model) { fail(statusEl, "Choose an Ollama model. Use Detect models to list what the server has pulled."); return; }
      runAction(statusEl, "Testing Ollama connection…", () =>
        testAndCommit(statusEl, { ollamaHost: typedHost(), ollamaModel: model }, "local", `Ollama connected (${model}).`),
      );
    });
  }

  private renderStepConfigureEndpoint(ctx: Step2Context): void {
    const { st } = this;
    const { body, footer, runAction, testAndCommit } = ctx;
    body.createEl("h3", { text: "OpenAI-compatible endpoint" });
    const hostInp = makeInp(body, "Endpoint host", "cc-wizard-host-input", "text", "http://localhost:1234", st.epHost, (v) => { st.epHost = v; });
    makeInp(body, "Endpoint model", "cc-wizard-model-input", "text", "Model ID", st.epModel, (v) => { st.epModel = v; });
    makeInp(body, "Endpoint API key", "cc-wizard-key-input", "password", "Optional bearer key", st.epKey, (v) => { st.epKey = v; });
    const statusEl = div(body, "cc-wizard-status", { role: "status" });
    makeBtn(footer, "mod-cta cc-wizard-connect", "Test & connect", () => {
      if (!st.epHost.trim()) { fail(statusEl, "Enter an endpoint host URL."); hostInp.focus(); return; }
      runAction(statusEl, "Testing endpoint…", () =>
        testAndCommit(
          statusEl,
          {
            openaiCompatHost: st.epHost.trim(),
            openaiCompatModel: st.epModel.trim(),
            openaiCompatKey: st.epKey.trim(),
          },
          "custom",
          `Endpoint connected (${sanitizeEndpointForDisplay(st.epHost.trim())}).`,
        ),
      );
    });
  }

  private renderStepConfigureDevice(ctx: Step2Context): void {
    const { st } = this;
    const { body, footer, runAction, testAndCommit } = ctx;
    body.createEl("h3", { text: "On-device GPU" });
    makeSel(body, "On-device model", "cc-wizard-model-select", this.deps.modelCatalogs().device.setupChoices(), st.deviceModel, (v) => { st.deviceModel = v; });
    const statusEl = div(body, "cc-wizard-status", { role: "status" });
    makeBtn(footer, "mod-cta cc-wizard-connect", "Check GPU & connect", () => {
      runAction(statusEl, "Checking WebGPU support…", () =>
        testAndCommit(
          statusEl,
          { deviceChatModel: st.deviceModel },
          "device",
          "On-device GPU selected.",
        ),
      );
    });
  }
}

interface Step2Context {
  body: HTMLElement;
  footer: HTMLElement;
  canCommit: () => boolean;
  runAction: (statusEl: HTMLElement, waiting: string, work: () => Promise<void>) => void;
  done: (msg: string) => void;
  testAndCommit: (
    statusEl: HTMLElement,
    candidateOverrides: Partial<PluginSettings>,
    backend: PluginSettings["chatBackend"],
    summaryMsg: string,
  ) => Promise<void>;
}
