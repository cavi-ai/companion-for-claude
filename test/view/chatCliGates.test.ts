import { CliProvider } from "../../src/providers/cliProvider";
import { claudeBackend } from "../../src/cli/backends/claude";
import type { CliRuntime } from "../../src/cli/runtime";
import { ConnectionController } from "../../src/providers/connection";
import { unavailableStore } from "../../src/secrets/store";
import { describe, expect, it, vi } from "vitest";
import { App, FakeElement, Platform, clearNotices, getLastOpenedModal, getNoticeMessages, WorkspaceLeaf } from "../fakes/obsidian";
import { ChatView } from "../../src/view/ChatView";
import { DEFAULT_SETTINGS, type PluginSettings } from "../../src/types";
import type ClaudeCompanionPlugin from "../../src/main";
import type { ChatCapabilities } from "../../src/providers/router";
import { defaultChatControls } from "../../src/claude/chatControls";
import type { ModelCatalog } from "../../src/models/catalog";
import { catalogOver } from "../fakes/modelsApi";
import { conversationFakes } from "../fakes/conversations";
import { CHOSEN_MODEL, noPrices, reportedCatalogs } from "../fakes/modelCatalogs";

const CLI: ChatCapabilities = { agentActions: true, claudeControls: false, metered: false, local: false, cli: true };
const API: ChatCapabilities = { agentActions: true, claudeControls: true, metered: true, local: false, cli: false };
const NOT_CLI: ChatCapabilities = { agentActions: false, claudeControls: false, metered: false, local: false, cli: false };

/** Plugin stub for the blocked-send re-probe gate in ChatView.run(): a mutable sign-in state that `refresh()` can flip. */
function gatePluginStub(initiallySignedIn: boolean, refreshSignsIn: boolean): { plugin: ClaudeCompanionPlugin; refresh: ReturnType<typeof vi.fn> } {
  const state = { signedIn: initiallySignedIn };
  const settings = { ...structuredClone(DEFAULT_SETTINGS), chatBackend: "claude-cli", claudeCodeModel: CHOSEN_MODEL };
  const refresh = vi.fn(async () => {
    state.signedIn = refreshSignsIn;
    return { ok: state.signedIn };
  });
  const plugin = {
    settings,
    modelCatalogs: reportedCatalogs, modelPrices: noPrices, router: () => ({
      chatBackend: "claude-cli",
      chatProvider: () =>
        state.signedIn
          ? { provider: { id: "claude-cli", hasCredentials: () => true }, model: settings.claudeCodeModel }
          : { provider: { id: "anthropic", hasCredentials: () => false }, model: CHOSEN_MODEL },
      chatCapabilities: () => (state.signedIn ? CLI : NOT_CLI),
      claudeCli: { hasCredentials: () => state.signedIn, available: () => true, refresh },
      anthropic: { hasCredentials: () => false },
    }),
    secrets: () => ({ available: () => false }),
  } as unknown as ClaudeCompanionPlugin;
  return { plugin, refresh };
}

function pluginStub(settings: Partial<PluginSettings>, caps: ChatCapabilities, cliSignedIn: boolean): ClaudeCompanionPlugin & { cliTurnRunner: ReturnType<typeof vi.fn>; saveSettings: ReturnType<typeof vi.fn> } {
  const runner = { run: vi.fn(async () => ({ text: "", trace: [] })) };
  const resolved = { ...structuredClone(DEFAULT_SETTINGS), ...settings };
  return {
    settings: resolved,
    modelCatalogs: reportedCatalogs, modelPrices: noPrices, router: () => ({
      chatProvider: () => ({ provider: { id: caps.cli ? "claude-cli" : "anthropic", hasCredentials: () => true }, model: CHOSEN_MODEL }),
      chatCapabilities: () => caps,
      chatToolCapable: async () => true,
      chatReasoningActive: async () => false,
      chatBackend: settings.chatBackend ?? "claude",
      claudeCli: { hasCredentials: () => cliSignedIn, available: () => true },
      anthropic: { hasCredentials: () => !cliSignedIn },
    }),
    cliTurnRunner: vi.fn(async () => runner),
    ...conversationFakes({ conversations: [{ id: "c1", title: "Chat", createdAt: 1, updatedAt: 1, messages: [] }], activeId: "c1" }, resolved).host,
    interruptCliTurn: vi.fn(),
    secrets: () => ({ available: () => false }),
    saveSettings: vi.fn(async () => undefined),
    onboarding: () => ({ continueOnboarding: vi.fn(async () => undefined) }),
    composeSystemPrompt: () => "sys",
    agentTools: () => ({ definitions: () => [] }),
    externalMcpTools: async () => [],
  } as unknown as ClaudeCompanionPlugin & { cliTurnRunner: ReturnType<typeof vi.fn>; saveSettings: ReturnType<typeof vi.fn> };
}

/** Render the composer controls row (model switcher, mode control, tune button) via the real renderControls(). */
function renderedControls(settings: Partial<PluginSettings>, registry?: ModelCatalog) {
  const plugin = pluginStub(settings, API, false);
  if (registry) plugin.modelCatalogs = () => ({ claude: registry, "claude-cli": registry });
  const view = new ChatView(new WorkspaceLeaf(new App()), plugin);
  const seam = view as unknown as { controls: unknown; controlsEl: HTMLElement; renderControls(): void };
  seam.controls = defaultChatControls(CHOSEN_MODEL);
  seam.controlsEl = new FakeElement() as unknown as HTMLElement;
  seam.renderControls();
  return { view, plugin, controlsEl: seam.controlsEl as unknown as FakeElement };
}

describe("ChatView on the claude-cli backend", () => {
  it.each(["backend", "model"] as const)("owns the immediate send while checking CLI readiness and retains the draft if its %s changes", async change => {
    clearNotices();
    const { plugin, refresh } = gatePluginStub(false, true);
    let finish!: () => void;
    const ready = new Promise<void>(resolve => { finish = resolve; });
    const perform = refresh.getMockImplementation()!;
    refresh.mockImplementationOnce(async () => { await ready; return perform(); });
    const view = new ChatView(new WorkspaceLeaf(new App()), plugin);
    const seam = view as unknown as {
      controls: ReturnType<typeof defaultChatControls>; inputEl: HTMLTextAreaElement; messagesEl: HTMLElement;
      submission: { pending: boolean }; onSend(): Promise<void>;
    };
    seam.controls = defaultChatControls(CHOSEN_MODEL);
    seam.inputEl = new FakeElement("textarea") as unknown as HTMLTextAreaElement;
    seam.inputEl.value = "Send using the selected CLI";
    seam.messagesEl = new FakeElement() as unknown as HTMLElement;
    const sending = seam.onSend();
    try {
      expect(seam.submission.pending).toBe(true);
      expect(refresh).toHaveBeenCalledTimes(1);
      if (change === "backend") plugin.settings.chatBackend = "claude";
      else plugin.settings.claudeCodeModel = "claude-opus-4-6";
    } finally { finish(); await sending; }
    expect(seam.submission.pending).toBe(false);
    expect(seam.inputEl.value).toBe("Send using the selected CLI");
    expect(getNoticeMessages()).toEqual([]);
  });
  it("picks the Claude Code runner for a turn and hands it the modal callbacks", async () => {
    const plugin = pluginStub({ chatBackend: "claude-cli" }, CLI, true);
    const view = new ChatView(new WorkspaceLeaf(new App()), plugin);
    const request = { system: "sys", messages: [{ role: "user", content: "hi" }], model: "claude-sonnet-5", maxTokens: 10, tools: [] };
    const picked = await (view as unknown as { runners: { turnRunnerFor(deps: unknown, request: unknown): Promise<unknown> } }).runners.turnRunnerFor({}, request);
    expect(plugin.cliTurnRunner).toHaveBeenCalledWith(expect.objectContaining({ conversationId: "c1", run: "off", model: "claude-sonnet-5", transcript: "" }));
    const call = plugin.cliTurnRunner.mock.calls[0]![0] as { deps: { confirmWrite: unknown; proposeEdit: unknown } };
    expect(typeof call.deps.confirmWrite).toBe("function");
    expect(typeof call.deps.proposeEdit).toBe("function");
    expect(picked).toBe(await plugin.cliTurnRunner.mock.results[0]!.value);
  });

  it("uses the provider loop when capabilities are not cli", async () => {
    const plugin = pluginStub({}, API, false);
    const view = new ChatView(new WorkspaceLeaf(new App()), plugin);
    const request = { system: "sys", messages: [{ role: "user", content: "hi" }], model: "m", maxTokens: 10 };
    const deps = { stream: vi.fn(), execute: vi.fn(), maxIterations: 1 };
    const picked = await (view as unknown as { runners: { turnRunnerFor(deps: unknown, request: unknown): Promise<{ run: unknown }> } }).runners.turnRunnerFor(deps, request);
    expect(plugin.cliTurnRunner).not.toHaveBeenCalled();
    expect(typeof picked.run).toBe("function");
  });

  it("offers vault actions in the overflow menu on the CLI backend", () => {
    const view = new ChatView(new WorkspaceLeaf(new App()), pluginStub({ chatBackend: "claude-cli" }, CLI, true));
    (view as unknown as { openOverflowMenu(): void }).openOverflowMenu();
    const content = getLastOpenedModal()?.contentEl as unknown as FakeElement;
    const buttons = content.querySelectorAll("button");
    expect(buttons.some((b) => b.getAttribute("aria-label") === "Act on vault" || (b.textContent ?? "").includes("Act on vault"))).toBe(true);
  });

  it("leaves Act on vault and Plan mode to the composer toolbar on mobile", () => {
    Platform.isMobile = true;
    try {
      const view = new ChatView(new WorkspaceLeaf(new App()), pluginStub({ chatBackend: "claude" }, API, false));
      (view as unknown as { openOverflowMenu(): void }).openOverflowMenu();
      const labels = (getLastOpenedModal()?.contentEl as unknown as FakeElement).querySelectorAll("button").map((b) => b.getAttribute("aria-label"));
      expect(labels).toContain("Settings");
      expect(labels).not.toContain("Act on vault");
      expect(labels).not.toContain("Plan mode");
    } finally {
      Platform.isMobile = false;
    }
  });

  it("offers Research Desk in the mobile overflow and activates it", () => {
    const plugin = pluginStub({ chatBackend: "claude-cli" }, CLI, true);
    const activateResearchDesk = vi.fn();
    Object.assign(plugin, { research: () => ({ activateResearchDesk }) });
    const view = new ChatView(new WorkspaceLeaf(new App()), plugin);

    (view as unknown as { openOverflowMenu(): void }).openOverflowMenu();
    const item = (getLastOpenedModal()!.contentEl as unknown as FakeElement)
      .querySelectorAll("button")
      .find((button) => button.getAttribute("aria-label") === "Research Desk");
    item?.dispatchEvent({ type: "click" });

    expect(item).toBeDefined();
    expect(activateResearchDesk).toHaveBeenCalledTimes(1);
  });

  it("offers Claude Code sign-in on the setup card when the CLI is signed in and no key exists", () => {
    const view = new ChatView(new WorkspaceLeaf(new App()), pluginStub({ chatBackend: "claude", apiKey: "" }, API, true));
    const host = new FakeElement() as unknown as HTMLElement;
    (view as unknown as { setupCard: { render(parent: HTMLElement): void } }).setupCard.render(host);
    const buttons = (host as unknown as FakeElement).querySelectorAll("button");
    expect(buttons.some((b) => b.textContent === "Use Claude Code sign-in")).toBe(true);
  });

  it("offers Codex sign-in on the setup card when Codex is signed in, and switches the backend on click", async () => {
    const plugin = pluginStub({ chatBackend: "claude", apiKey: "" }, API, false);
    plugin.router = () => ({
      chatBackend: "claude",
      claudeCli: { hasCredentials: () => false, available: () => true, refresh: async () => ({ ok: false }) },
      codexCli: { hasCredentials: () => true, available: () => true, refresh: async () => ({ ok: true }) },
      opencodeCli: { hasCredentials: () => false, available: () => true, refresh: async () => ({ ok: false }) },
      anthropic: { hasCredentials: () => false },
      chatCapabilities: () => NOT_CLI,
      chatProvider: () => ({ provider: { id: "anthropic", hasCredentials: () => false }, model: CHOSEN_MODEL }),
    }) as unknown as ClaudeCompanionPlugin["router"];
    const connection = new ConnectionController({ settings: () => plugin.settings, test: async () => ({ ok: true, detail: "Connected" }), save: () => plugin.saveSettings(), store: unavailableStore() });
    plugin.connection = () => connection;
    const view = new ChatView(new WorkspaceLeaf(new App()), plugin);
    const host = new FakeElement() as unknown as HTMLElement;
    const seam = view as unknown as { messagesEl: HTMLElement; setupCard: { render(parent: HTMLElement): void }; renderEmptyState(): void; refreshModelLabel(): void };
    seam.messagesEl = host;
    seam.renderEmptyState = () => {};
    seam.refreshModelLabel = () => {};
    seam.setupCard.render(host);
    const buttons = (host as unknown as FakeElement).querySelectorAll("button");
    const codexButton = buttons.find((b) => b.textContent === "Use Codex sign-in");
    expect(codexButton).toBeDefined();
    codexButton?.dispatchEvent({ type: "click" });
    await vi.waitFor(() => expect(plugin.settings.chatBackend).toBe("codex-cli"));
  });

  it("leads the setup card with Claude Code when the CLI is signed in", () => {
    const view = new ChatView(new WorkspaceLeaf(new App()), pluginStub({ chatBackend: "claude", apiKey: "" }, API, true));
    const host = new FakeElement() as unknown as HTMLElement;
    (view as unknown as { setupCard: { render(parent: HTMLElement): void } }).setupCard.render(host);
    const sub = (host as unknown as FakeElement).querySelector(".cc-setup-sub");
    expect(sub?.textContent).toMatch(/^Claude Code is signed in on this computer/);
  });

  it("shows the not-signed-in Notice and does not start the turn when the preflight blocks the send", async () => {
    clearNotices();
    const { plugin, refresh } = gatePluginStub(false, false);
    const view = new ChatView(new WorkspaceLeaf(new App()), plugin);
    const started = await (view as unknown as { run(text: string): Promise<boolean> }).run("hello");
    expect(started).toBe(false);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(getNoticeMessages()).toEqual(["Claude Code is not signed in. Run `claude auth login` in a terminal. You can also add an API key in Companion settings."]);
  });

  it("shows what keeps the installed CLI from running, in the send notice and on the setup card", async () => {
    clearNotices();
    let problem: string | undefined = "Claude Code 2.1.257 does not support --print, which Companion needs to run it. Install a version that does.";
    const claudeCli = new CliProvider(claudeBackend, {
      find: async () => ({ executable: "/usr/local/bin/claude", version: "2.1.257" }),
      probe: async () => ({ loggedIn: false, method: "", ...(problem ? { problem } : {}) }),
    } as unknown as CliRuntime);
    const { plugin } = gatePluginStub(false, false);
    const router = plugin.router();
    plugin.router = () => ({ ...router, claudeCli });
    const view = new ChatView(new WorkspaceLeaf(new App()), plugin);
    expect(await (view as unknown as { run(text: string): Promise<boolean> }).run("hello")).toBe(false);
    expect(getNoticeMessages()).toEqual([`${problem} You can also add an API key in Companion settings.`]);

    const host = new FakeElement() as unknown as HTMLElement;
    const seam = view as unknown as { messagesEl: HTMLElement; refreshModelLabel(): void; setupCard: { render(parent: HTMLElement): void } };
    seam.messagesEl = host;
    seam.refreshModelLabel = () => {};
    seam.setupCard.render(host);
    const shown = () => (host as unknown as FakeElement).querySelector(".cc-setup-cli-signedout-text")?.textContent;
    const buttons = () => (host as unknown as FakeElement).querySelector(".cc-setup-cli-signedout")!.querySelectorAll("button").map((b) => b.textContent);
    const recheck = () => (host as unknown as FakeElement).querySelector(".cc-setup-cli-recheck")!.dispatchEvent({ type: "click" });
    expect(shown()).toBe(problem);
    expect(buttons()).toEqual(["Re-check"]);
    problem = "Claude Code 2.1.258 does not support --verbose, which Companion needs to run it. Install a version that does.";
    recheck();
    await vi.waitFor(() => expect(shown()).toBe(problem));
    expect(buttons()).toEqual(["Re-check"]);

    const lastProblem = problem;
    problem = undefined;
    recheck();
    await vi.waitFor(() => expect(shown()).toBe("Claude Code is not signed in. Run `claude auth login` in a terminal."));
    expect(buttons()).toEqual(["Copy command", "Re-check"]);
    problem = lastProblem;
    recheck();
    await vi.waitFor(() => expect(shown()).toBe(lastProblem));
    expect(buttons()).toEqual(["Re-check"]);
  });

  it("re-probes once on a blocked send and proceeds when the CLI is now signed in", async () => {
    clearNotices();
    const { plugin, refresh } = gatePluginStub(false, true);
    const view = new ChatView(new WorkspaceLeaf(new App()), plugin);
    await (view as unknown as { run(text: string): Promise<boolean> }).run("hello");
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(getNoticeMessages().some((m) => m.includes("not signed in"))).toBe(false);
    // Past the gate, the unstubbed persistence call fails — proof the send was not blocked.
    expect(getNoticeMessages().some((m) => m.includes("Couldn't save this request"))).toBe(true);
  });

  it("background-probes the setup card once and renders the CLI button after it flips signed in, never stacking probes", async () => {
    const state = { signedIn: false };
    let resolveRefresh!: () => void;
    const refresh = vi.fn(
      () =>
        new Promise<{ ok: boolean }>((resolve) => {
          resolveRefresh = () => {
            state.signedIn = true;
            resolve({ ok: true });
          };
        }),
    );
    const plugin = {
      settings: { ...structuredClone(DEFAULT_SETTINGS), chatBackend: "claude", apiKey: "" },
      modelCatalogs: reportedCatalogs, modelPrices: noPrices, router: () => ({
        chatBackend: "claude",
        claudeCli: { hasCredentials: () => state.signedIn, available: () => true, refresh },
        anthropic: { hasCredentials: () => false },
      }),
      secrets: () => ({ available: () => false }),
    } as unknown as ClaudeCompanionPlugin;
    const view = new ChatView(new WorkspaceLeaf(new App()), plugin);
    const host = new FakeElement() as unknown as HTMLElement;
    const seam = view as unknown as { messagesEl: HTMLElement; setupCard: { render(parent: HTMLElement): void } };
    seam.messagesEl = host;

    seam.setupCard.render(host);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect((host as unknown as FakeElement).querySelectorAll("button").some((b) => b.textContent === "Use Claude Code sign-in")).toBe(false);

    resolveRefresh();
    await Promise.resolve();
    await Promise.resolve();

    expect((host as unknown as FakeElement).querySelectorAll("button").some((b) => b.textContent === "Use Claude Code sign-in")).toBe(true);
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});

describe("ChatView composer control order", () => {
  it("places the reasoning indicator between the model select and the mode control", () => {
    const { controlsEl } = renderedControls({});
    const modelIdx = controlsEl.children.findIndex((c) => c.classList.has("cc-ctl-model"));
    const reasoningIdx = controlsEl.children.findIndex((c) => c.classList.has("cc-reasoning-indicator"));
    const modeIdx = controlsEl.children.findIndex((c) => c.classList.has("cc-mode-control"));
    expect(modelIdx).toBe(0);
    expect(reasoningIdx).toBeGreaterThan(modelIdx);
    expect(modeIdx).toBeGreaterThan(reasoningIdx);
  });
});

describe("ChatView composer model discovery", () => {
  it("adds supported controls to the mounted composer after initial discovery", async () => {
    const fetch = vi.fn(async () => ({ data: [{
      type: "model", id: CHOSEN_MODEL, max_input_tokens: 350_000,
      capabilities: { thinking: { supported: true, types: { enabled: { supported: true } } } },
    }] }));
    const registry = catalogOver(() => "test-credential", fetch);
    const { controlsEl, view } = renderedControls({ chatBackend: "claude" }, registry);
    const gauge = new FakeElement();
    const { header } = view as unknown as { header: { mountUsage(parent: HTMLElement): void } };
    header.mountUsage(gauge as unknown as HTMLElement);
    const select = controlsEl.querySelector("select");
    const thinking = () => controlsEl.querySelectorAll("button").find(button => button.getAttribute("aria-label") === "Extended thinking");
    expect(thinking()).toBeUndefined();

    await registry.refresh();

    await vi.waitFor(() => expect(thinking()).toBeDefined());
    expect(controlsEl.querySelector("select")).toBe(select);
    expect(gauge.querySelector(".cc-usage-text")?.textContent).toContain("350k ctx");
  });

  it.each([{ type: "pointerdown" }, { type: "keydown", key: " " }])("refreshes the mounted select on $type", async event => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const fetch = vi.fn(async () => ({ data: [{ type: "model", id: "claude-first-test-model" }] }));
      const registry = catalogOver(() => "test-credential", fetch);
      const { controlsEl } = renderedControls({ chatBackend: "claude" }, registry);
      const select = controlsEl.querySelector("select")!;
      const options = () => select.querySelectorAll("option").map(option => option.getAttribute("value"));
      await vi.waitFor(() => expect(options()).toContain("claude:claude-first-test-model"));
      const selected = select.value;

      vi.setSystemTime(Date.now() + 10 * 60_000);
      fetch.mockResolvedValue({ data: [{ type: "model", id: "claude-next-test-model" }] });
      select.dispatchEvent(event);

      await vi.waitFor(() => expect(options()).toContain("claude:claude-next-test-model"));
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(controlsEl.querySelector("select")).toBe(select);
      expect(select.value).toBe(selected);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("ChatView composer mode control", () => {
  it("renders one Ask / Plan / Act control with three radios", () => {
    const { controlsEl } = renderedControls({ agentAllowWrites: false });
    const control = controlsEl.querySelector(".cc-mode-control");
    expect(control).not.toBeNull();
    const radios = control!.querySelectorAll('[role="radio"]');
    expect(radios.length).toBe(3);
  });

  it("Act sets agentAllowWrites and saves; Plan leaves it and flips plan state; Ask clears both", () => {
    const { view, plugin, controlsEl } = renderedControls({ agentAllowWrites: false });
    const radios = controlsEl.querySelector(".cc-mode-control")!.querySelectorAll('[role="radio"]');
    const [ask, plan, act] = radios;
    const currentMode = () => view.mode.mode;

    act!.dispatchEvent({ type: "click" });
    expect(plugin.settings.agentAllowWrites).toBe(true);
    expect(plugin.saveSettings).toHaveBeenCalled();
    expect(currentMode()).toBe("act");
    expect(act!.getAttribute("aria-checked")).toBe("true");

    plan!.dispatchEvent({ type: "click" });
    expect(plugin.settings.agentAllowWrites).toBe(true); // untouched by Plan
    expect(currentMode()).toBe("plan");
    expect(plan!.getAttribute("aria-checked")).toBe("true");

    ask!.dispatchEvent({ type: "click" });
    expect(plugin.settings.agentAllowWrites).toBe(false);
    expect(currentMode()).toBe("ask");
    expect(ask!.getAttribute("aria-checked")).toBe("true");
  });

  it("shows a writes setting changed outside this chat on the next capability refresh", () => {
    const { view, plugin, controlsEl } = renderedControls({ agentAllowWrites: true });
    const checked = () => controlsEl.querySelector(".cc-mode-control")!.querySelectorAll('[role="radio"]').find((b) => b.getAttribute("aria-checked") === "true")?.getAttribute("aria-label");
    expect(checked()).toMatch(/^Act/);
    plugin.settings.agentAllowWrites = false;
    view.mode.setCapable(true);
    expect(checked()).toMatch(/^Ask/);
  });

  it("restores the previous mode and setting when saveSettings rejects", async () => {
    const { view, plugin, controlsEl } = renderedControls({ agentAllowWrites: false });
    (plugin.saveSettings as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("disk full"));
    const currentMode = () => view.mode.mode;

    await view.mode.change("act");

    expect(plugin.settings.agentAllowWrites).toBe(false);
    expect(currentMode()).toBe("ask");
    const radios = controlsEl.querySelector(".cc-mode-control")!.querySelectorAll('[role="radio"]');
    expect(radios.find((b) => b.getAttribute("aria-label")?.startsWith("Ask"))?.getAttribute("aria-checked")).toBe("true");
    expect(getNoticeMessages().some((m) => m.includes("Couldn't save the mode"))).toBe(true);
  });
});
