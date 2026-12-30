import { describe, expect, it, vi } from "vitest";

const { requestUrlMock } = vi.hoisted(() => ({
  requestUrlMock: vi.fn(async (options: { url: string }) => {
    if (options.url.includes("/api/tags")) {
      return { status: 200, json: { models: [{ name: "llama3.1:latest" }] }, text: "" };
    }
    return { status: 200, json: { data: [{ id: "model-abc" }] }, text: "" };
  }),
}));

vi.mock("obsidian", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  requestUrl: requestUrlMock,
}));

import {
  App,
  ButtonComponent,
  DropdownComponent,
  FakeElement,
  getLastOpenedModal,
  openSettingTab,
  Setting,
  TextComponent,
  WorkspaceLeaf,
} from "../fakes/obsidian";
import { acpBackendFor } from "../../src/cli/backends/acp";
import { agyBackend } from "../../src/cli/backends/agy";
import { ConnectionController } from "../../src/providers/connection";
import { ClaudeCompanionSettingTab } from "../../src/settings";
import { connectionItems, type ConnectionItemsContext } from "../../src/settingsItems/connection";
import { localModelsItems, type LocalModelsItemsContext } from "../../src/settingsItems/localModels";
import { DEFAULT_SETTINGS, type PluginSettings } from "../../src/types";
import { ChatView } from "../../src/view/ChatView";
import { SetupCard, type SetupCardDeps } from "../../src/view/chat/SetupCard";
import { ProviderSetupWizardModal, type ProviderSetupWizardDeps } from "../../src/view/ProviderSetupWizardModal";
import type { ProviderStatus } from "../../src/providers/types";
import { QuickOptionsModal } from "../../src/view/QuickOptionsModal";
import { ProviderRouter } from "../../src/providers/router";
import { OllamaProvider } from "../../src/providers/ollama";
import { claudeBackend } from "../../src/cli/backends/claude";
import type { CliRuntime } from "../../src/cli/runtime";
import { CliProvider } from "../../src/providers/cliProvider";
import { secretIdFor } from "../../src/secrets/store";
import { conversationFakes } from "../fakes/conversations";
import { catalogsOver, CHOSEN_MODEL, noPrices, reportedCatalogs } from "../fakes/modelCatalogs";
import { fakeSemantic } from "../fakes/semantic";
import type ClaudeCompanionPlugin from "../../src/main";

function createWizardEnv(overrides: {
  settings?: Partial<PluginSettings>;
  agySignedIn?: boolean;
  agyInstalled?: boolean;
  claudeSignedIn?: boolean;
  claudeInstalled?: boolean;
  anthropicTest?: (candidate: PluginSettings) => Promise<{ ok: boolean; detail: string }>;
  ollamaTest?: () => Promise<{ ok: boolean; detail: string }>;
  ollamaModels?: () => Promise<string[]>;
  endpointTest?: () => Promise<{ ok: boolean; detail: string }>;
  deviceTest?: () => Promise<{ ok: boolean; detail: string }>;
} = {}) {
  const app = new App();
  const settings: PluginSettings = { ...structuredClone(DEFAULT_SETTINGS), ...overrides.settings };
  const storeMap = new Map<string, string>();
  const store = {
    available: () => true,
    get: (id: string) => storeMap.get(id) ?? null,
    set: (id: string, val: string) => {
      storeMap.set(id, val);
      return true;
    },
  };
  const state = {
    agySignedIn: overrides.agySignedIn ?? false,
    agyInstalled: overrides.agyInstalled ?? overrides.agySignedIn ?? false,
    claudeSignedIn: overrides.claudeSignedIn ?? false,
    claudeInstalled: overrides.claudeInstalled ?? overrides.claudeSignedIn ?? false,
  };

  const makeCli = (
    id: "agy-cli" | "claude-cli" | "codex-cli" | "opencode-cli",
    label: string,
    binary: string,
    isSignedIn: () => boolean,
    isInstalled: () => boolean,
  ) => ({
    id,
    label,
    available: () => true,
    hasCredentials: () => isSignedIn(),
    probe: () =>
      isInstalled()
        ? {
            executable: `/usr/local/bin/${binary}`,
            version: "1.4.3",
            loggedIn: isSignedIn(),
            method: isSignedIn() ? label : "",
          }
        : null,
    refresh: vi.fn(async () => ({
      ok: isSignedIn(),
      detail: isSignedIn() ? `${label} ready` : `${label} not signed in`,
    })),
    test: vi.fn(async () => ({
      ok: isSignedIn(),
      detail: isSignedIn() ? `${label} ready` : `${label} is not signed in.`,
    })),
    listModels: vi.fn(async () => [{ id: "gemini-2.5-pro", label: "Gemini 2.5 Pro" }]),
    modelLabel: (m: string) => m || `${label} default`,
  });

  const agyCli = makeCli("agy-cli", "Antigravity", "agy", () => state.agySignedIn, () => state.agyInstalled);
  const claudeCli = makeCli("claude-cli", "Claude Code", "claude", () => state.claudeSignedIn, () => state.claudeInstalled);
  const codexCli = makeCli("codex-cli", "Codex", "codex", () => false, () => false);
  const opencodeCli = makeCli("opencode-cli", "OpenCode", "opencode", () => false, () => false);

  const acpChecked: string[] = [];
  const acpRuntime = {
    find: async (backend: { binary: string }) => (backend.binary ? { executable: `/bin/${backend.binary}`, version: "" } : null),
    probe: async (backend: { protocol?: { commandLine(): string } }) => {
      acpChecked.push(backend.protocol?.commandLine() ?? "");
      return { loggedIn: true, method: "Scripted agent", version: "4.5.6" };
    },
    listModels: async () => [{ id: "m1", label: "Model one" }],
  } as unknown as CliRuntime;
  const acpCli = new CliProvider(acpBackendFor(() => settings.acpCommand), acpRuntime);

  const router = {
    get chatBackend() {
      return settings.chatBackend;
    },
    anthropic: {
      hasCredentials: () => Boolean(settings.apiKey.trim() || settings.oauthToken.trim()),
      test: vi.fn(async () => (overrides.anthropicTest ? overrides.anthropicTest(settings) : { ok: true, detail: "Connected" })),
    },
    ollama: {
      hasCredentials: () => true,
      listModels: vi.fn(overrides.ollamaModels ?? (async () => ["llama3.1", "qwen2.5"])),
      capabilities: vi.fn(async () => ["tools", "thinking"]),
      test: vi.fn(overrides.ollamaTest ?? (async () => ({ ok: true, detail: "Ollama ready" }))),
    },
    openaiCompat: {
      hasCredentials: () => Boolean(settings.openaiCompatHost.trim()),
      listModels: vi.fn(async () => ["local-mlx"]),
      test: vi.fn(overrides.endpointTest ?? (async () => ({ ok: true, detail: "Endpoint ready" }))),
    },
    device: {
      hasCredentials: () => true,
      test: vi.fn(overrides.deviceTest ?? (async () => ({ ok: true, detail: "WebGPU ready" }))),
    },
    agyCli,
    claudeCli,
    codexCli,
    opencodeCli,
    acpCli,
  };

  const saveSettings = vi.fn(async () => undefined);
  const connection = new ConnectionController({
    settings: () => settings,
    store,
    save: saveSettings,
    test: async (candidate) => {
      if (candidate.chatBackend === "agy-cli") return agyCli.test();
      if (candidate.chatBackend === "claude-cli") return claudeCli.test();
      if (candidate.chatBackend === "codex-cli") return codexCli.test();
      if (candidate.chatBackend === "opencode-cli") return opencodeCli.test();
      if (candidate.chatBackend === "acp-cli") return acpCli.test();
      return overrides.anthropicTest ? overrides.anthropicTest(candidate) : { ok: true, detail: "Connected" };
    },
  });

  const openDesktopIntegrations = vi.fn();
  const activateChat = vi.fn();
  const refreshViews = vi.fn();

  const deps: ProviderSetupWizardDeps = {
    settings: () => settings,
    saveSettings,
    router: () => router as never,
    connection: () => connection,
    secrets: () => store,
    modelCatalogs: reportedCatalogs,
    testAcpCommand: (command) => new CliProvider(acpBackendFor(() => command), acpRuntime).test(),
    ...(overrides.ollamaTest || overrides.endpointTest || overrides.deviceTest ? {
      testCandidate: async (candidate: PluginSettings) => {
        const r = new ProviderRouter(candidate);
        if (candidate.chatBackend === "local") return overrides.ollamaTest?.() ?? r.ollama.test(candidate.ollamaModel);
        if (candidate.chatBackend === "custom") return overrides.endpointTest?.() ?? r.openaiCompat.test(candidate.openaiCompatModel);
        return overrides.deviceTest?.() ?? r.device.test();
      },
    } : {}),
    detectOllamaModels: overrides.ollamaModels
      ? async () => overrides.ollamaModels!()
      : async (h) => new OllamaProvider(h, "").listModels(),
    refreshViews,
    openDesktopIntegrations,
    activateChat,
    isMobile: () => false,
  };

  return {
    app,
    settings,
    state,
    router,
    acpChecked,
    connection,
    store,
    saveSettings,
    openDesktopIntegrations,
    activateChat,
    refreshViews,
    deps,
  };
}

function selectProvider(content: FakeElement, backend: string): void {
  content.querySelectorAll(".cc-wizard-provider-card")
    .find((el) => el.getAttribute("data-provider") === backend)!
    .dispatchEvent({ type: "click" });
}

describe("ProviderSetupWizardModal 3-step guided flows & adversarial edge cases", () => {
  it("completes the 3-step flow for signed-in Antigravity (agy-cli) and offers desktop integrations or Start chatting", async () => {
    const env = createWizardEnv({ agySignedIn: true, agyInstalled: true });
    const modal = new ProviderSetupWizardModal(env.app as never, env.deps);
    modal.open();
    const content = modal.contentEl as unknown as FakeElement;

    const agyCard = content.querySelectorAll(".cc-wizard-provider-card").find((el) => el.getAttribute("data-provider") === "agy-cli");
    expect(agyCard).toBeDefined();
    expect(agyCard?.querySelector(".cc-wizard-badge")?.textContent).toBe("Signed in");
    agyCard!.dispatchEvent({ type: "click" });

    // Step 2: signed-in Antigravity
    await vi.waitFor(() => expect(content.querySelector(".cc-wizard-connect")?.textContent).toBe("Use Antigravity"));
    content.querySelector(".cc-wizard-connect")!.dispatchEvent({ type: "click" });

    // Step 3: Connected summary
    await vi.waitFor(() => expect(env.settings.chatBackend).toBe("agy-cli"));
    await vi.waitFor(() => expect(content.querySelector(".cc-wizard-summary")?.querySelector("p")?.textContent).toContain("Antigravity connected"));
    expect(content.querySelector(".cc-wizard-desktop-integrations")?.textContent).toBe("Set up desktop & CLI vault tools…");

    content.querySelector(".cc-wizard-finish")!.dispatchEvent({ type: "click" });
    expect(env.activateChat).toHaveBeenCalledTimes(1);
    expect(env.refreshViews).toHaveBeenCalled();
  });

  it("offers the models a signed-in command reports", async () => {
    const env = createWizardEnv({ agySignedIn: true, agyInstalled: true });
    const catalogs = catalogsOver({ settings: env.settings, router: () => env.router });
    const modal = new ProviderSetupWizardModal(env.app as never, { ...env.deps, modelCatalogs: () => catalogs });
    modal.open();
    const content = modal.contentEl as unknown as FakeElement;
    selectProvider(content, "agy-cli");
    await vi.waitFor(() => expect(content.querySelector(".cc-wizard-model-select")?.querySelectorAll("option").map((option) => option.textContent)).toContain("Gemini 2.5 Pro"));
    modal.close();
  });

  it.each([
    { how: "picks a reported model", field: ".cc-wizard-model-select", event: "change", id: CHOSEN_MODEL },
    { how: "types a model id", field: ".cc-wizard-model-input", event: "input", id: "gateway/model" },
  ])("asks for a model after connecting Claude Code and starts chat once the user $how", async ({ field, event, id }) => {
    const env = createWizardEnv({ claudeSignedIn: true, settings: { model: "api-model" } });
    const modal = new ProviderSetupWizardModal(env.app as never, env.deps);
    modal.open();
    const content = modal.contentEl as unknown as FakeElement;
    selectProvider(content, "claude-cli");
    content.querySelector(".cc-wizard-connect")!.dispatchEvent({ type: "click" });
    await vi.waitFor(() => expect(content.querySelector(".cc-wizard-finish")).toBeTruthy());
    const finish = content.querySelector(".cc-wizard-finish")! as unknown as HTMLButtonElement & FakeElement;
    expect(finish.disabled).toBe(true);
    const offered = content.querySelector(".cc-wizard-model-select")!.querySelectorAll("option").map((option) => option.getAttribute("value"));
    expect(offered[0]).toBe("");
    expect(offered).toContain(CHOSEN_MODEL);

    const control = content.querySelector(field)!;
    control.value = id;
    control.dispatchEvent({ type: event });
    expect(finish.disabled).toBe(false);
    finish.dispatchEvent({ type: "click" });
    await vi.waitFor(() => expect(env.activateChat).toHaveBeenCalledTimes(1));
    expect(env.settings).toMatchObject({ claudeCodeModel: id, model: "api-model", customModel: "" });
    expect(env.saveSettings).toHaveBeenCalledTimes(2);
  });

  it("recovers from an installed-but-signed-out CLI via Copy command and Re-check", async () => {
    const env = createWizardEnv({ claudeSignedIn: false, claudeInstalled: true });
    const modal = new ProviderSetupWizardModal(env.app as never, env.deps);
    modal.open();
    const content = modal.contentEl as unknown as FakeElement;

    const claudeCard = content.querySelectorAll(".cc-wizard-provider-card").find((el) => el.getAttribute("data-provider") === "claude-cli")!;
    expect(claudeCard.querySelector(".cc-wizard-badge")?.textContent).toBe("Sign-in required");
    claudeCard.dispatchEvent({ type: "click" });

    // Step 2 shows sign-in command, Copy command, and Re-check
    expect(content.querySelector(".cc-wizard-cmd-code")?.textContent).toBe("claude auth login");
    expect(content.querySelector(".cc-wizard-copy-cmd")?.textContent).toBe("Copy command");

    // First Re-check while still signed out stays on Step 2 with error detail
    content.querySelector(".cc-wizard-recheck")!.dispatchEvent({ type: "click" });
    await vi.waitFor(() => expect(content.querySelector(".cc-wizard-status")?.textContent).toContain("not signed in"));
    expect(env.settings.chatBackend).toBe("claude");

    // User completes login in terminal, then clicks Re-check
    env.state.claudeSignedIn = true;
    content.querySelector(".cc-wizard-recheck")!.dispatchEvent({ type: "click" });
    await vi.waitFor(() => expect(env.settings.chatBackend).toBe("claude-cli"));
    await vi.waitFor(() => expect(content.querySelector(".cc-wizard-summary")?.querySelector("p")?.textContent).toContain("Claude Code connected"));
  });

  it("says what keeps the installed CLI from running on the provider card and the configure step", async () => {
    const problem = "Claude Code 2.1.257 does not support --print, which Companion needs to run it. Install a version that does.";
    const claudeCli = new CliProvider(claudeBackend, {
      find: async () => ({ executable: "/usr/local/bin/claude", version: "2.1.257" }),
      probe: async () => ({ loggedIn: false, method: "", problem }),
    } as unknown as CliRuntime);
    await claudeCli.refresh();
    const env = createWizardEnv();
    const router = env.deps.router();
    Object.defineProperty(router, "claudeCli", { value: claudeCli });
    const modal = new ProviderSetupWizardModal(env.app as never, env.deps);
    modal.open();
    const content = modal.contentEl as unknown as FakeElement;
    const card = content.querySelectorAll(".cc-wizard-provider-card").find((el) => el.getAttribute("data-provider") === "claude-cli")!;
    expect(card.querySelector(".cc-wizard-badge")?.textContent).toBe("Cannot run");
    expect(card.querySelector(".cc-wizard-card-detail")?.textContent).toBe(problem);
    card.dispatchEvent({ type: "click" });
    expect(content.querySelector(".cc-wizard-status")?.textContent).toBe(problem);
    expect(content.querySelector(".cc-wizard-copy-cmd")).toBeNull();
    expect(content.querySelector(".cc-wizard-cmd-code")).toBeNull();
    expect(content.querySelector(".cc-wizard-recheck")?.textContent).toBe("Re-check");
  });

  it("recovers when a missing CLI binary is installed and signed in before clicking Re-check", async () => {
    const env = createWizardEnv({ agySignedIn: false, agyInstalled: false });
    const modal = new ProviderSetupWizardModal(env.app as never, env.deps);
    modal.open();
    const content = modal.contentEl as unknown as FakeElement;

    const agyCard = content.querySelectorAll(".cc-wizard-provider-card").find((el) => el.getAttribute("data-provider") === "agy-cli")!;
    expect(agyCard.querySelector(".cc-wizard-badge")?.textContent).toBe("Not detected");
    agyCard.dispatchEvent({ type: "click" });

    expect(content.querySelector(".cc-wizard-status")?.textContent).toContain("was not found");
    env.state.agyInstalled = true;
    env.state.agySignedIn = true;
    content.querySelector(".cc-wizard-recheck")!.dispatchEvent({ type: "click" });
    await vi.waitFor(() => expect(env.settings.chatBackend).toBe("agy-cli"));
    await vi.waitFor(() => expect(content.querySelector(".cc-wizard-summary")?.querySelector("p")?.textContent).toContain("Antigravity connected"));
  });

  it("rolls back settings on invalid Anthropic API key or unreachable Ollama server", async () => {
    const env = createWizardEnv({
      settings: { chatBackend: "claude-cli", ollamaHost: "http://localhost:11434", ollamaModel: "llama3.1" },
      anthropicTest: async () => ({ ok: false, detail: "Invalid Anthropic credential (HTTP 401)" }),
      ollamaTest: async () => ({ ok: false, detail: "Cannot reach Ollama at http://127.0.0.1:9999" }),
    });
    const modal = new ProviderSetupWizardModal(env.app as never, env.deps);
    modal.open();
    const content = modal.contentEl as unknown as FakeElement;

    // 1. Try invalid Claude API key
    content.querySelectorAll(".cc-wizard-provider-card").find((el) => el.getAttribute("data-provider") === "claude")!.dispatchEvent({ type: "click" });
    const keyInput = content.querySelector(".cc-wizard-input")!;
    keyInput.value = "sk-ant-invalid-input";
    keyInput.dispatchEvent({ type: "input" });
    content.querySelector(".cc-wizard-connect")!.dispatchEvent({ type: "click" });

    await vi.waitFor(() => expect(content.querySelector(".cc-wizard-status")?.textContent).toContain("HTTP 401"));
    expect(env.settings.chatBackend).toBe("claude-cli");
    expect(env.settings.apiKey).toBe("");

    // 2. Go back, try unreachable Ollama server
    content.querySelector(".cc-wizard-back")!.dispatchEvent({ type: "click" });
    content.querySelectorAll(".cc-wizard-provider-card").find((el) => el.getAttribute("data-provider") === "local")!.dispatchEvent({ type: "click" });
    const hostInput = content.querySelector(".cc-wizard-host-input")!;
    hostInput.value = "http://127.0.0.1:9999";
    hostInput.dispatchEvent({ type: "input" });
    content.querySelector(".cc-wizard-connect")!.dispatchEvent({ type: "click" });

    await vi.waitFor(() => expect(content.querySelector(".cc-wizard-status")?.textContent).toContain("Cannot reach Ollama"));
    expect(env.settings.chatBackend).toBe("claude-cli");
    expect(env.settings.ollamaHost).toBe("http://localhost:11434");
  });

  it("ignores late probe and verification completions after the modal is closed", async () => {
    let finishCheck!: (res: { ok: boolean; detail: string }) => void;
    const env = createWizardEnv({
      settings: { ollamaModel: "saved-model" },
      ollamaTest: () => new Promise((resolve) => { finishCheck = resolve; }),
    });
    const modal = new ProviderSetupWizardModal(env.app as never, env.deps);
    modal.open();
    const content = modal.contentEl as unknown as FakeElement;

    content.querySelectorAll(".cc-wizard-provider-card").find((el) => el.getAttribute("data-provider") === "local")!.dispatchEvent({ type: "click" });
    content.querySelector(".cc-wizard-connect")!.dispatchEvent({ type: "click" });
    modal.close();

    finishCheck({ ok: true, detail: "Late success" });
    await Promise.resolve();
    await Promise.resolve();
    expect(env.settings.chatBackend).toBe("claude");
    expect(content.children).toHaveLength(0);
  });

  it("keeps Back and provider fields disabled until verification returns", async () => {
    let finishCheck!: (res: { ok: boolean; detail: string }) => void;
    const env = createWizardEnv({ settings: { ollamaModel: "saved-model" }, ollamaTest: () => new Promise((resolve) => { finishCheck = resolve; }) });
    const modal = new ProviderSetupWizardModal(env.app as never, env.deps);
    modal.open();
    const content = modal.contentEl as unknown as FakeElement;
    selectProvider(content, "local");
    const back = content.querySelector(".cc-wizard-back")!;
    const host = content.querySelector(".cc-wizard-host-input")!;
    content.querySelector(".cc-wizard-connect")!.dispatchEvent({ type: "click" });
    expect(back.disabled).toBe(true);
    expect(host.disabled).toBe(true);
    back.dispatchEvent({ type: "click" });
    expect(content.querySelector(".cc-wizard-host-input")).toBe(host);
    finishCheck({ ok: false, detail: "Connection refused" });
    await vi.waitFor(() => expect(back.disabled).toBe(false));
    expect(host.disabled).toBe(false);
    expect(env.settings.chatBackend).toBe("claude");
    expect(env.saveSettings).not.toHaveBeenCalled();
  });

  it("restores previous endpoint settings and stored key after a save rejects", async () => {
    const env = createWizardEnv({
      settings: { openaiCompatHost: "http://previous:1234", openaiCompatModel: "previous-model", openaiCompatKey: "previous-key" },
      endpointTest: async () => ({ ok: true, detail: "Connected" }),
    });
    const id = secretIdFor("openaiCompatKey");
    env.store.set(id, env.settings.openaiCompatKey);
    env.saveSettings.mockImplementationOnce(async () => {
      env.store.set(id, env.settings.openaiCompatKey);
      throw new Error("Disk full");
    });
    const modal = new ProviderSetupWizardModal(env.app as never, env.deps);
    modal.open();
    const content = modal.contentEl as unknown as FakeElement;
    selectProvider(content, "custom");
    const input = content.querySelector(".cc-wizard-key-input")!;
    input.value = "replacement-key";
    input.dispatchEvent({ type: "input" });
    content.querySelector(".cc-wizard-connect")!.dispatchEvent({ type: "click" });
    await vi.waitFor(() => expect(content.querySelector(".cc-wizard-status")?.textContent).toContain("Disk full"));
    expect(env.settings).toMatchObject({
      chatBackend: "claude", openaiCompatHost: "http://previous:1234", openaiCompatModel: "previous-model", openaiCompatKey: "previous-key",
    });
    expect(env.store.get(id)).toBe("previous-key");
    expect(env.saveSettings).toHaveBeenCalledTimes(2);
    expect(content.querySelector(".cc-wizard-summary")).toBeNull();
  });

  it.each([
    { backend: "local", json: { models: [] }, detail: /no models pulled/i },
    { backend: "custom", json: { data: [{ id: "other-model" }] }, detail: /missing-model.*not listed/i },
  ])("rejects an unavailable selected model for $backend", async ({ backend, json, detail }) => {
    requestUrlMock.mockResolvedValueOnce({ status: 200, json, text: "" } as Awaited<ReturnType<typeof requestUrlMock>>);
    const env = createWizardEnv({
      settings: { ollamaModel: "missing-model", openaiCompatHost: "http://localhost:1234", openaiCompatModel: "missing-model" },
    });
    const modal = new ProviderSetupWizardModal(env.app as never, env.deps);
    modal.open();
    const content = modal.contentEl as unknown as FakeElement;
    selectProvider(content, backend);
    content.querySelector(".cc-wizard-connect")!.dispatchEvent({ type: "click" });
    await vi.waitFor(() => expect(content.querySelector(".cc-wizard-status")?.textContent ?? "").toMatch(detail));
    expect(env.settings.chatBackend).toBe("claude");
    expect(env.saveSettings).not.toHaveBeenCalled();
  });

  it("does not connect an endpoint until a model is entered", async () => {
    const env = createWizardEnv({ settings: { openaiCompatHost: "http://localhost:1234", openaiCompatModel: "" } });
    const modal = new ProviderSetupWizardModal(env.app as never, env.deps);
    modal.open();
    const content = modal.contentEl as unknown as FakeElement;
    selectProvider(content, "custom");
    content.querySelector(".cc-wizard-connect")!.dispatchEvent({ type: "click" });
    await vi.waitFor(() => expect(content.querySelector(".cc-wizard-status")?.textContent).toContain("Enter the model ID"));
    expect(env.settings).toMatchObject({ chatBackend: "claude", openaiCompatModel: "" });
    expect(env.saveSettings).not.toHaveBeenCalled();
  });

  it("offers the models the typed Ollama host reports and connects only the one the user picks", async () => {
    const env = createWizardEnv({ ollamaModels: async () => ["served-a:latest", "served-b:4b"], ollamaTest: async () => ({ ok: true, detail: "Connected" }) });
    const modal = new ProviderSetupWizardModal(env.app as never, env.deps);
    modal.open();
    const content = modal.contentEl as unknown as FakeElement;
    selectProvider(content, "local");
    const status = () => content.querySelector(".cc-wizard-status")?.textContent ?? "";
    content.querySelector(".cc-wizard-connect")!.dispatchEvent({ type: "click" });
    expect(status()).toMatch(/choose an ollama model/i);
    content.querySelector(".cc-wizard-detect")!.dispatchEvent({ type: "click" });
    await vi.waitFor(() => expect(status()).toContain("Detected 2 model(s)"));
    const select = content.querySelector(".cc-wizard-model-select")!;
    expect(select.querySelectorAll("option").map((option) => option.getAttribute("value"))).toEqual(["", "served-a:latest", "served-b:4b"]);
    await vi.waitFor(() => expect(content.querySelector(".cc-wizard-connect")!.disabled).toBe(false));
    content.querySelector(".cc-wizard-connect")!.dispatchEvent({ type: "click" });
    expect(status()).toMatch(/choose an ollama model/i);
    expect(env.settings.chatBackend).toBe("claude");

    select.value = "served-b:4b";
    select.dispatchEvent({ type: "change" });
    content.querySelector(".cc-wizard-connect")!.dispatchEvent({ type: "click" });
    await vi.waitFor(() => expect(env.settings).toMatchObject({ chatBackend: "local", ollamaModel: "served-b:4b" }));
  });

  it("lists every model of a slow Ollama server whose lookups together outlast one request's limit", async () => {
    const env = createWizardEnv();
    const names = ["slow-a", "slow-b", "slow-c"];
    const after = <T>(ms: number, value: T): Promise<T> => new Promise((resolve) => { setTimeout(() => resolve(value), ms); });
    const reply = requestUrlMock.getMockImplementation()!;
    requestUrlMock.mockImplementation((({ url }: { url: string }) => after(15_000, { status: 200, text: "", json: url.endsWith("/api/tags") ? { models: names.map((name) => ({ name })) } : { capabilities: ["completion"] } })) as never);
    const { detectOllamaModels: _detect, ...deps } = env.deps;
    const modal = new ProviderSetupWizardModal(env.app as never, deps);
    vi.useFakeTimers();
    try {
      modal.open();
      const content = modal.contentEl as unknown as FakeElement;
      selectProvider(content, "local");
      content.querySelector(".cc-wizard-detect")!.dispatchEvent({ type: "click" });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(content.querySelector(".cc-wizard-status")?.textContent).toBe("Detected 3 model(s): slow-a, slow-b, slow-c");
    } finally {
      vi.useRealTimers();
      requestUrlMock.mockImplementation(reply);
      modal.close();
    }
  });

  it("requires the on-device model download even when the GPU is available", async () => {
    const env = createWizardEnv({ deviceTest: async () => ({ ok: true, detail: "GPU ready" }) });
    const modal = new ProviderSetupWizardModal(env.app as never, env.deps);
    modal.open();
    const content = modal.contentEl as unknown as FakeElement;
    selectProvider(content, "device");
    const cache = { open: async () => ({ match: async () => undefined as Response | undefined }) };
    vi.stubGlobal("caches", cache);
    try {
      content.querySelector(".cc-wizard-connect")!.dispatchEvent({ type: "click" });
      await vi.waitFor(() => expect(content.querySelector(".cc-wizard-status")?.textContent ?? "").toMatch(/download.*model/i));
      expect(env.saveSettings).not.toHaveBeenCalled();
      cache.open = async () => ({ match: async () => new Response() });
      content.querySelector(".cc-wizard-connect")!.dispatchEvent({ type: "click" });
      await vi.waitFor(() => expect(content.querySelector(".cc-wizard-summary")).not.toBeNull());
      expect(env.settings.chatBackend).toBe("device");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("verifies Claude environment credentials without asking for another credential", async () => {
    const test = vi.fn(async () => ({ ok: true, detail: "Connected" }));
    const env = createWizardEnv({ settings: { authMode: "oauthToken", oauthToken: "previous-token" }, anthropicTest: test });
    const modal = new ProviderSetupWizardModal(env.app as never, env.deps);
    modal.open();
    const content = modal.contentEl as unknown as FakeElement;
    selectProvider(content, "claude");
    const mode = content.querySelector(".cc-wizard-auth-mode")!;
    expect(mode.querySelectorAll("option").map((el) => el.getAttribute("value"))).toContain("environment");
    mode.value = "environment";
    mode.dispatchEvent({ type: "change" });
    expect(content.querySelector(".cc-wizard-input")).toBeNull();
    content.querySelector(".cc-wizard-connect")!.dispatchEvent({ type: "click" });
    await vi.waitFor(() => expect(env.settings.authMode).toBe("environment"));
    expect(test).toHaveBeenCalledWith(expect.objectContaining({ authMode: "environment", oauthToken: "previous-token" }));
  });

  it("probes newly entered epHost and ollamaHost with a real ProviderRouter rather than stale initial settings", async () => {
    requestUrlMock.mockClear();
    const env = createWizardEnv({
      settings: {
        chatBackend: "claude",
        openaiCompatHost: "http://initial-custom-host:1234",
        openaiCompatModel: "model-abc",
        ollamaHost: "http://initial-ollama-host:11434",
        ollamaModel: "llama3.1",
      },
    });

    const modal = new ProviderSetupWizardModal(env.app as never, env.deps);
    modal.open();
    const content = modal.contentEl as unknown as FakeElement;

    // 1. Test custom endpoint with newly entered host
    content.querySelectorAll(".cc-wizard-provider-card").find((el) => el.getAttribute("data-provider") === "custom")!.dispatchEvent({ type: "click" });
    const hostInput = content.querySelector(".cc-wizard-host-input")!;
    hostInput.value = "http://freshly-typed-custom:8080";
    hostInput.dispatchEvent({ type: "input" });

    // Initial settings must NOT be mutated before test succeeds
    expect(env.settings.openaiCompatHost).toBe("http://initial-custom-host:1234");

    content.querySelector(".cc-wizard-connect")!.dispatchEvent({ type: "click" });

    // Verify requestUrl was invoked with the newly typed candidate host, not the stale initial host
    await vi.waitFor(() => {
      const calls = requestUrlMock.mock.calls;
      const lastCall = calls[calls.length - 1]?.[0] as { url: string } | undefined;
      expect(lastCall?.url).toContain("http://freshly-typed-custom:8080/v1/models");
    });
    await vi.waitFor(() => expect(env.settings.chatBackend).toBe("custom"));
    expect(env.settings.openaiCompatHost).toBe("http://freshly-typed-custom:8080");

    modal.close();

    // 2. Test Ollama endpoint with newly entered host in a fresh modal
    const modal2 = new ProviderSetupWizardModal(env.app as never, env.deps);
    modal2.open();
    const content2 = modal2.contentEl as unknown as FakeElement;

    content2.querySelectorAll(".cc-wizard-provider-card").find((el) => el.getAttribute("data-provider") === "local")!.dispatchEvent({ type: "click" });
    const ollamaInput = content2.querySelector(".cc-wizard-host-input")!;
    ollamaInput.value = "http://freshly-typed-ollama:11435";
    ollamaInput.dispatchEvent({ type: "input" });

    expect(env.settings.ollamaHost).toBe("http://initial-ollama-host:11434");

    content2.querySelector(".cc-wizard-connect")!.dispatchEvent({ type: "click" });

    await vi.waitFor(() => {
      const calls = requestUrlMock.mock.calls;
      const lastCall = calls[calls.length - 1]?.[0] as { url: string } | undefined;
      expect(lastCall?.url).toContain("http://freshly-typed-ollama:11435/api/tags");
    });
    await vi.waitFor(() => expect(env.settings.chatBackend).toBe("local"));
    expect(env.settings.ollamaHost).toBe("http://freshly-typed-ollama:11435");
    modal2.close();
  });

  it("checks the typed ACP command before saving it and connecting", async () => {
    const env = createWizardEnv({ settings: { chatBackend: "claude", acpModel: "from-another-agent" } });
    const modal = new ProviderSetupWizardModal(env.app as never, env.deps);
    modal.open();
    const content = modal.contentEl as unknown as FakeElement;
    selectProvider(content, "acp-cli");
    const command = content.querySelector(".cc-wizard-agent-command")!;
    command.value = "scripted --acp";
    command.dispatchEvent({ type: "input" });
    expect(env.settings.acpCommand).toBe("");
    expect(env.acpChecked).toEqual([]);
    content.querySelector(".cc-wizard-recheck")!.dispatchEvent({ type: "click" });
    await vi.waitFor(() => expect(env.settings.chatBackend).toBe("acp-cli"));
    expect(env.settings).toMatchObject({ acpCommand: "scripted --acp", acpModel: "" });
    expect(new Set(env.acpChecked)).toEqual(new Set(["scripted --acp"]));
  });

  it.each([false, true])("keeps the working ACP agent when a draft check fails or the wizard closes (closed: %s)", async (close) => {
    const env = createWizardEnv({ settings: { chatBackend: "acp-cli", acpCommand: "working --acp", acpModel: "m1" } });
    let finish: (result: ProviderStatus) => void = () => undefined;
    const testAcpCommand = vi.fn((_command: string) => new Promise<ProviderStatus>((resolve) => { finish = resolve; }));
    const modal = new ProviderSetupWizardModal(env.app as never, { ...env.deps, testAcpCommand });
    modal.open();
    const content = modal.contentEl as unknown as FakeElement;
    selectProvider(content, "acp-cli");
    const command = content.querySelector(".cc-wizard-agent-command")!;
    command.value = "candidate --acp";
    command.dispatchEvent({ type: "input" });
    const recheck = content.querySelector(".cc-wizard-recheck")!;
    recheck.dispatchEvent({ type: "click" });
    await vi.waitFor(() => expect(testAcpCommand).toHaveBeenCalledWith("candidate --acp"));
    expect(env.settings).toMatchObject({ acpCommand: "working --acp", acpModel: "m1" });
    if (close) modal.close();
    finish(close ? { ok: true, detail: "Ready" } : { ok: false, detail: "Check failed" });
    if (close) await Promise.resolve();
    else await vi.waitFor(() => expect(content.querySelector(".cc-wizard-status")?.textContent).toBe("Check failed"));
    expect(env.settings).toMatchObject({ chatBackend: "acp-cli", acpCommand: "working --acp", acpModel: "m1" });
    expect(env.saveSettings).not.toHaveBeenCalled();
    if (!close) modal.close();
  });

  it("fills in a documented agent command without running it", () => {
    const env = createWizardEnv();
    const modal = new ProviderSetupWizardModal(env.app as never, env.deps);
    modal.open();
    const content = modal.contentEl as unknown as FakeElement;
    selectProvider(content, "acp-cli");
    content.querySelectorAll(".cc-wizard-agent-preset").find((button) => button.textContent === "Gemini CLI")!.dispatchEvent({ type: "click" });
    expect(content.querySelector(".cc-wizard-agent-command")!.value).toBe("gemini --acp");
    expect(env.acpChecked).toEqual([]);
  });

  it("buffers CLI model edits in draft state and only commits to settings on connect", async () => {
    const env = createWizardEnv({
      settings: { chatBackend: "claude", agyModel: "gemini-2.5-flash" },
      agySignedIn: true,
      agyInstalled: true,
    });
    const modal = new ProviderSetupWizardModal(env.app as never, env.deps);
    modal.open();
    const content = modal.contentEl as unknown as FakeElement;

    const agyCard = content.querySelectorAll(".cc-wizard-provider-card").find((el) => el.getAttribute("data-provider") === "agy-cli")!;
    agyCard.dispatchEvent({ type: "click" });

    const modelSelect = content.querySelector(".cc-wizard-model-select")!;
    modelSelect.value = "gemini-2.5-pro";
    modelSelect.dispatchEvent({ type: "change" });

    // Settings must not be mutated yet while still in draft mode
    expect(env.settings.agyModel).toBe("gemini-2.5-flash");

    // Click "Use Antigravity"
    content.querySelector(".cc-wizard-connect")!.dispatchEvent({ type: "click" });

    await vi.waitFor(() => expect(env.settings.chatBackend).toBe("agy-cli"));
    expect(env.settings.agyModel).toBe("gemini-2.5-pro");
  });
});

describe("SetupCard signed-out CLI re-check without draft loss and non-empty chat wizard entry", () => {
  it("renders signed-out CLI hint with Copy command and Re-check, then promotes to Use sign-in without losing a typed key", async () => {
    let agyLogged = false;
    const env = createWizardEnv();
    const openWizard = vi.fn();
    const parent = new FakeElement();
    const deps: SetupCardDeps = {
      plugin: {
        settings: env.settings,
        secrets: () => ({ available: () => true } as never),
        router: () => env.router as never,
        connection: () => env.connection,
      },
      cliEntries: () => [
        {
          backend: agyBackend,
          provider: {
            available: () => true,
            hasCredentials: () => agyLogged,
            probe: () => ({ executable: "/usr/local/bin/agy", version: "1.4.3", loggedIn: agyLogged, method: agyLogged ? "Antigravity" : "" }),
            refresh: async () => { agyLogged = true; },
          },
        },
      ],
      messagesEl: () => parent as unknown as HTMLElement,
      hasMessages: () => false,
      renderEmptyState: vi.fn(),
      refreshModelLabel: vi.fn(),
      chooseModel: vi.fn(),
      openSettings: vi.fn(),
      openWizard,
    };

    const card = new SetupCard(deps);
    card.render(parent as unknown as HTMLElement);

    // Type a partial API key while signed-out CLI row is shown
    const keyField = parent.querySelector(".cc-setup-input")!;
    keyField.value = "sk-ant-partial-draft";
    keyField.dispatchEvent({ type: "input" });

    expect(parent.querySelector(".cc-setup-cli-signedout")).not.toBeNull();
    expect(parent.querySelector(".cc-setup-cli-copy")?.textContent).toBe("Copy command");
    const recheckBtn = parent.querySelector(".cc-setup-cli-recheck")!;
    recheckBtn.dispatchEvent({ type: "click" });

    await vi.waitFor(() => expect(parent.querySelector(".cc-setup-cli-use")?.textContent).toBe("Use Antigravity sign-in"));
    expect(parent.querySelector(".cc-setup-cli-signedout")).toBeNull();
    expect(parent.querySelector(".cc-setup-input")?.value).toBe("sk-ant-partial-draft");

    // Guided setup button opens wizard
    parent.querySelector(".cc-setup-wizard")!.dispatchEvent({ type: "click" });
    expect(openWizard).toHaveBeenCalledTimes(1);
  });

  it("exposes Connect Companion… in HeaderControls overflow and QuickOptionsModal when a non-empty chat is unconnected", () => {
    const openSetupWizard = vi.fn();
    const settings: PluginSettings = { ...structuredClone(DEFAULT_SETTINGS), chatBackend: "claude", apiKey: "" };
    const plugin = {
      settings,
      modelCatalogs: reportedCatalogs, modelPrices: noPrices,
      router: () => ({
        chatBackend: "claude",
        chatProvider: () => ({ provider: { id: "anthropic", hasCredentials: () => false }, model: CHOSEN_MODEL }),
        chatCapabilities: () => ({ agentActions: true, claudeControls: true, metered: true, local: false, cli: false }),
        anthropic: { hasCredentials: () => false },
        claudeCli: { hasCredentials: () => false, available: () => true },
      }),
      ...conversationFakes({
        conversations: [{ id: "c1", title: "Existing chat", createdAt: 1, updatedAt: 1, messages: [{ role: "user", content: "hi" }] }],
        activeId: "c1",
      }, settings).host,
      secrets: () => ({ available: () => true }),
      saveSettings: vi.fn(async () => undefined),
      onboarding: () => ({ openSetupWizard }),
      composeSystemPrompt: () => "sys",
      agentTools: () => ({ definitions: () => [] }),
      externalMcpTools: async () => [],
    } as unknown as ClaudeCompanionPlugin;

    const view = new ChatView(new WorkspaceLeaf(new App()) as never, plugin);
    (view as unknown as { openOverflowMenu(): void }).openOverflowMenu();
    const overflowContent = getLastOpenedModal()?.contentEl as unknown as FakeElement;
    const connectBtn = overflowContent.querySelectorAll("button").find((b) => b.getAttribute("aria-label") === "Connect Companion…");
    expect(connectBtn).toBeDefined();
    connectBtn!.dispatchEvent({ type: "click" });
    expect(openSetupWizard).toHaveBeenCalledTimes(1);

    // QuickOptionsModal also renders Connect Companion… when needsConnection is true
    const quickModal = new QuickOptionsModal(new App() as never, "chat", {
      snapshot: () => ({
        needsConnection: true,
        chatBackend: "claude",
        chatModel: CHOSEN_MODEL,
        agentModeEnabled: true,
        vaultContextEnabled: false,
        memoryIngestOnSave: false,
        utilityBackend: "claude",
        sourceEnrichOnCreate: true,
        sourceInboxFolder: "Clippings",
        sourceCaptureEnabled: true,
        clipperStatus: "current",
        semanticEnabled: true,
        embeddingEngine: "builtin",
        embeddingModel: "arctic",
        embeddingHealth: "Ready",
        indexHealth: "Ready",
        memoryEnabled: true,
        memoryFolder: "Claude/Sessions",
        memoryAutoConsolidate: false,
        discoveryEnabled: true,
        researchModel: "chat",
      }),
      save: vi.fn(),
      run: vi.fn(),
      openAllSettings: vi.fn(),
      openDesktopIntegrations: vi.fn(),
      openSetupWizard,
    });
    quickModal.open();
    const quickConnectBtn = (quickModal.contentEl as unknown as FakeElement).querySelector(".cc-quick-options-connect");
    expect(quickConnectBtn?.textContent).toBe("Connect Companion…");
    quickConnectBtn!.dispatchEvent({ type: "click" });
    expect(openSetupWizard).toHaveBeenCalledTimes(2);
  });
});

describe("SettingsNavigation and connectionItems / localModelsItems coverage", () => {
  it("renders Step 1 — connect to Claude in SettingsNavigation on the Chat & models tab when unconnected", () => {
    const env = createWizardEnv({ settings: { chatBackend: "agy-cli", apiKey: "" }, agySignedIn: false });
    const openSetupWizard = vi.fn();
    const plugin = {
      settings: env.settings,
      saveSettings: env.saveSettings,
      modelCatalogs: reportedCatalogs, modelPrices: noPrices,
      onSettingsChanged: () => () => {},
      router: () => ({
        ...env.router,
        chatProvider: () => ({ provider: { id: "agy-cli", label: "Antigravity" }, model: "" }),
        providerLabel: () => "Antigravity",
      }),
      secrets: () => ({ available: () => true }),
      secretsWriteFailures: () => [],
      externalMcp: () => ({ errorFor: () => null, test: async () => ({ ok: true }) }),
      mcpRunning: () => false,
      semantic: () => fakeSemantic(),
      activity: { snapshot: () => ({ records: [] }) },
      ontology: () => undefined,
      clipperSetup: () => ({ templatesStale: () => false }),
      refreshViews: env.refreshViews,
      onboarding: () => ({ loadOntologyOnStart: async () => {}, openSetupWizard }),
      desktopIntegrations: () => ({ open: () => {} }),
      publishing: () => ({ publishedItems: () => [], unpublishItem: async () => {}, testPublishToken: async () => ({ ok: true, message: "" }) }),
    } as unknown as ClaudeCompanionPlugin;

    const tab = new ClaudeCompanionSettingTab(new App() as never, plugin as never);
    openSettingTab(tab as never);
    const container = tab.containerEl as unknown as FakeElement;
    const names = container.querySelectorAll(".setting-item-name").map((el) => el.textContent);
    expect(names).toContain("Step 1 — connect to Claude");

    const buttons = container.querySelectorAll("button");
    const guidedBtn = buttons.find((b) => b.textContent === "Guided setup…");
    expect(guidedBtn).toBeDefined();
    guidedBtn!.dispatchEvent({ type: "click" });
    expect(openSetupWizard).toHaveBeenCalledTimes(1);
  });

  it("renders connectionItems and localModelsItems actions (Antigravity check/model, Ollama detect/test, endpoint detect/test)", async () => {
    const env = createWizardEnv({
      settings: { chatBackend: "agy-cli", agyModel: "gemini-2.5-pro", authMode: "oauthToken" },
      agySignedIn: true,
      agyInstalled: true,
    });
    const connCtx: ConnectionItemsContext = {
      plugin: {
        settings: env.settings,
        saveSettings: env.saveSettings,
        refreshViews: env.refreshViews,
        router: () => env.router as never,
        connection: () => env.connection,
        modelCatalogs: reportedCatalogs,
        onSettingsChanged: () => () => {},
        deviceChat: () => ({ busy: () => false, cancel: () => {}, download: async () => {} }) as never,
        onboarding: () => ({ openSetupWizard: () => {} }) as never,
      },
      storageBlurb: () => "Stored in device secret storage.",
      renderStatus: (el, status) => el.setText(status.detail),
    };

    type RenderableRow = { name?: string; render?: (setting: Setting, group?: undefined) => unknown };
    const items = connectionItems(connCtx) as unknown as RenderableRow[];
    const agyStatusRow = items.find((i) => i.name === "Antigravity")!;
    const agySetting = new Setting(new FakeElement("div"));
    agyStatusRow.render!(agySetting, undefined);
    const checkBtn = agySetting.components.find((c) => c instanceof ButtonComponent) as ButtonComponent;
    expect(checkBtn.buttonEl.textContent).toBe("Check Antigravity");
    checkBtn.simulateClick();
    await vi.waitFor(() => expect(env.router.agyCli.test).toHaveBeenCalledTimes(1));

    const commandSetting = new Setting(new FakeElement("div"));
    items.find((i) => i.name === "ACP agent command")!.render!(commandSetting, undefined);
    (commandSetting.components.find((c) => c instanceof TextComponent) as TextComponent).simulateInput("scripted --acp");
    expect(env.acpChecked).toEqual([]);
    (commandSetting.components.find((c) => c instanceof ButtonComponent && c.buttonEl.textContent === "Save & check") as ButtonComponent).simulateClick();
    await vi.waitFor(() => expect(env.acpChecked).toEqual(["scripted --acp"]));
    expect(env.settings.acpCommand).toBe("scripted --acp");

    const agyModelRow = items.find((i) => i.name === "Antigravity model")!;
    const modelSetting = new Setting(new FakeElement("div"));
    agyModelRow.render!(modelSetting, undefined);
    await vi.waitFor(() => expect(env.router.agyCli.listModels).toHaveBeenCalled());
    const dd = modelSetting.components.find((c) => c instanceof DropdownComponent) as DropdownComponent;
    await vi.waitFor(() => expect(dd.options.get("gemini-2.5-pro")).toBe("Gemini 2.5 Pro"));

    // Local models items: Ollama detect & test, Endpoint detect & test
    const detected = { ollama: { host: env.settings.ollamaHost, models: new Map([["llama3.1", ["completion"]]]) }, endpoint: ["local-mlx"] };
    const update = vi.fn();
    const localCtx: LocalModelsItemsContext = {
      plugin: {
        settings: env.settings,
        saveSettings: env.saveSettings,
        onSettingsChanged: () => () => {},
        refreshViews: env.refreshViews,
        router: () => env.router as never,
        modelCatalogs: reportedCatalogs,
      },
      detected,
      update,
      renderStatus: (el, status) => el.setText(status.detail),
    };
    const localRows = localModelsItems(localCtx) as unknown as RenderableRow[];
    for (const row of localRows) {
      if (row.render) {
        const s = new Setting(new FakeElement("div"));
        row.render(s, undefined);
        for (const comp of s.components) {
          if (comp instanceof ButtonComponent) comp.simulateClick();
          if (comp instanceof TextComponent) comp.simulateInput("updated-val");
        }
      }
    }
    await vi.waitFor(() => expect(env.router.ollama.test).toHaveBeenCalled());
    await vi.waitFor(() => expect(env.router.openaiCompat.test).toHaveBeenCalled());
  });
});
