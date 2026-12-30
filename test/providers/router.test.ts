import { EventEmitter } from "node:events";
import { describe, it, expect, vi } from "vitest";
import { ProviderRouter } from "../../src/providers/router";
import { UtilityUnavailableError } from "../../src/providers/endpointPolicy";
import { resolveModelId } from "../../src/claude/models";
import { DEFAULT_SETTINGS, type PluginSettings } from "../../src/types";
import type { Provider } from "../../src/providers/types";

function settings(overrides: Partial<PluginSettings>): PluginSettings {
  return { ...DEFAULT_SETTINGS, apiKey: "sk-ant-api-test", ...overrides };
}

function routerWithAnthropicEnv(overrides: Partial<PluginSettings>, env: Record<string, string>): ProviderRouter {
  const target = window as typeof window & { process?: { env?: Record<string, string | undefined> } };
  const previous = target.process;
  target.process = { env };
  try {
    return new ProviderRouter(settings({
      authMode: "environment",
      apiKey: "",
      oauthToken: "",
      baseUrl: "",
      utilityBackend: "claude",
      ...overrides,
    }));
  } finally {
    target.process = previous;
  }
}

describe("ProviderRouter.resolve", () => {
  it.each(["claude-cli", "codex-cli", "opencode-cli", "agy-cli"] as const)("uses the API on mobile while preserving synced %s", (backend) => {
    const s = settings({ chatBackend: backend });
    const mobile = new ProviderRouter(s, undefined, { isMobile: true });
    expect(mobile.chatBackend).toBe("claude");
    expect(mobile.chatProvider().provider.id).toBe("anthropic");
    expect(s.chatBackend).toBe(backend);
    expect(new ProviderRouter(s).chatBackend).toBe(backend);
  });
  it("routes utility to claude by default", () => {
    const r = new ProviderRouter(settings({}));
    expect(r.resolve("utility").provider.id).toBe("anthropic");
  });

  it("answers utility work on Claude with the utility model, and with the chat model when it is empty", () => {
    const router = (utilityModel: string) => new ProviderRouter(settings({ model: "chat-model", utilityModel }));
    expect(router("small-model").resolve("utility").model).toBe("small-model");
    expect(router("small-model").resolve("chat").model).toBe("chat-model");
    expect(router("small-model").researchSelection()?.model).toBe("chat-model");
    expect(router("").resolve("utility").model).toBe("chat-model");
    const fallback = new ProviderRouter(settings({ model: "chat-model", utilityModel: "small-model", utilityBackend: "ollama" }));
    expect(fallback.resolveUtilityForRuntime({ isMobile: true, fallbackApproval: "allow" })).toMatchObject({ model: "small-model" });
  });

  it("routes utility to ollama with the chat model when no utility model is set", () => {
    const r = new ProviderRouter(settings({ utilityBackend: "ollama", ollamaModel: "qwen2.5" }));
    const res = r.resolve("utility");
    expect(res.provider.id).toBe("ollama");
    expect(res.model).toBe("qwen2.5");
  });

  it("splits utility onto its own smaller model when configured", () => {
    const r = new ProviderRouter(settings({ utilityBackend: "ollama", ollamaModel: "qwen2.5", ollamaUtilityModel: "qwen2.5:1.5b" }));
    const res = r.resolve("utility");
    expect(res.model).toBe("qwen2.5:1.5b");
    // …while local chat keeps the chat model.
    const chat = new ProviderRouter(settings({ chatBackend: "local", ollamaModel: "qwen2.5", ollamaUtilityModel: "qwen2.5:1.5b" }));
    expect(chat.resolve("chat").model).toBe("qwen2.5");
  });

  it("routes utility to the custom endpoint when configured", () => {
    const r = new ProviderRouter(settings({ utilityBackend: "custom", openaiCompatHost: "http://localhost:1234", openaiCompatModel: "mlx-3b" }));
    const res = r.resolve("utility");
    expect(res.provider.id).toBe("openai-compat");
    expect(res.model).toBe("mlx-3b");
  });

  it("keeps the configured custom utility backend when its host is missing", () => {
    const r = new ProviderRouter(settings({ utilityBackend: "custom", openaiCompatHost: "" }));
    expect(r.resolve("utility").provider.id).toBe("openai-compat");
  });

  it("routes chat to the custom endpoint when the backend is custom", () => {
    const r = new ProviderRouter(settings({ chatBackend: "custom", openaiCompatHost: "http://localhost:1234", openaiCompatModel: "mlx-3b" }));
    const res = r.resolve("chat");
    expect(res.provider.id).toBe("openai-compat");
    expect(res.model).toBe("mlx-3b");
  });

  it("falls back to claude chat when the custom endpoint is unconfigured", () => {
    const r = new ProviderRouter(settings({ chatBackend: "custom", openaiCompatHost: "" }));
    expect(r.resolve("chat").provider.id).toBe("anthropic");
  });

  it("get() returns each provider by id", () => {
    const r = new ProviderRouter(settings({}));
    expect(r.get("anthropic").id).toBe("anthropic");
    expect(r.get("ollama").id).toBe("ollama");
    expect(r.get("openai-compat").id).toBe("openai-compat");
  });
});

describe("ProviderRouter.resolveUtilityForRuntime", () => {
  it("does not return a callable provider for a mobile loopback endpoint before consent", () => {
    const configured = settings({ utilityBackend: "ollama", ollamaHost: "http://localhost:11434" });
    const r = new ProviderRouter(configured);

    expect(r.resolveUtilityForRuntime({ isMobile: true })).toEqual({
      state: "unavailable-loopback",
      backend: "ollama",
      endpoint: "http://localhost:11434",
    });
    expect(configured.utilityBackend).toBe("ollama");
  });

  it("selects a non-loopback configured endpoint on mobile", () => {
    const r = new ProviderRouter(settings({
      utilityBackend: "custom",
      openaiCompatHost: "http://192.168.1.24:1234",
      openaiCompatModel: "mlx-3b",
    }));

    const result = r.resolveUtilityForRuntime({ isMobile: true });
    expect(result.state).toBe("configured-provider");
    if (result.state !== "configured-provider") throw new Error("expected a configured provider");
    expect(result.provider.id).toBe("openai-compat");
    expect(result.model).toBe("mlx-3b");
  });

  it("selects Claude only when the session approved mobile loopback fallback", () => {
    const r = new ProviderRouter(settings({
      utilityBackend: "ollama",
      ollamaHost: "http://127.0.0.1:11434",
      model: "claude-sonnet-5-20260203",
    }));

    const result = r.resolveUtilityForRuntime({ isMobile: true, fallbackApproval: "allow" });
    expect(result.state).toBe("approved-Claude-fallback");
    if (result.state !== "approved-Claude-fallback") throw new Error("expected an approved fallback");
    expect(result.provider.id).toBe("anthropic");
    expect(result.model).toBe("claude-sonnet-5-20260203");
  });

  it("uses the environment auth gateway as the Claude policy and attribution endpoint", () => {
    const r = routerWithAnthropicEnv({}, {
      ANTHROPIC_API_KEY: "sk-ant-api-env",
      ANTHROPIC_BASE_URL: "https://gateway.example.com/anthropic",
    });

    const result = r.resolveUtilityForRuntime({ isMobile: true });

    expect(result.state).toBe("configured-provider");
    if (result.state !== "configured-provider") throw new Error("expected configured provider");
    expect(result.provider).toBe(r.anthropic);
    expect(result.endpoint).toBe("https://gateway.example.com/anthropic");
  });

  it.each([
    ["http://127.0.0.1:8787", "http://127.0.0.1:8787"],
    ["ftp://gateway.example.com/v1", "(invalid endpoint)"],
    ["https://alice:supersecret@gateway.example.com/v1", "https://gateway.example.com/v1"],
    ["https://gateway.example.com/v1?token=private", "https://gateway.example.com/v1"],
    ["https://gateway.example.com/v1#private", "https://gateway.example.com/v1"],
  ])("rejects and redacts an unusable mobile environment gateway %s", (baseUrl, displayed) => {
    const r = routerWithAnthropicEnv({}, {
      ANTHROPIC_API_KEY: "sk-ant-api-env",
      ANTHROPIC_BASE_URL: baseUrl,
    });

    const result = r.resolveUtilityForRuntime({ isMobile: true });

    expect(result.state).toBe("unavailable-without-Claude");
    if (result.state !== "unavailable-without-Claude") throw new Error("expected unavailable provider");
    expect(result.endpoint).toBe(displayed);
    expect("provider" in result).toBe(false);
    expect(JSON.stringify(result)).not.toMatch(/alice|supersecret|token=private/i);
  });

  it("attributes environment-mode Anthropic failures to the sanitized resolved gateway", async () => {
    const r = routerWithAnthropicEnv({}, {
      ANTHROPIC_API_KEY: "sk-ant-api-env",
      ANTHROPIC_BASE_URL: "https://gateway.example.com/anthropic",
    });
    const selection = r.resolveUtilityForRuntime({ isMobile: true });
    if (selection.state !== "configured-provider") throw new Error("expected configured provider");
    vi.spyOn(r.anthropic, "complete").mockRejectedValue(new Error("failed to fetch"));

    await expect(r.completeResolved(selection, { system: "sys", user: "private" })).rejects.toThrow(
      /Anthropic at https:\/\/gateway\.example\.com\/anthropic/i,
    );
  });

  it("does not offer a local utility fallback through an invalid environment-mode Claude gateway", () => {
    const r = routerWithAnthropicEnv({
      utilityBackend: "ollama",
      ollamaHost: "http://localhost:11434",
    }, {
      ANTHROPIC_API_KEY: "sk-ant-api-env",
      ANTHROPIC_BASE_URL: "https://alice:supersecret@gateway.example.com/v1?token=private",
    });

    const result = r.resolveUtilityForRuntime({ isMobile: true });

    expect(result).toEqual({
      state: "unavailable-without-Claude",
      backend: "claude",
      endpoint: "https://gateway.example.com/v1",
      reason: "invalid-endpoint",
    });
    expect("provider" in result).toBe(false);
    expect(JSON.stringify(result)).not.toMatch(/alice|supersecret|token=private/i);
  });
});

describe("ProviderRouter.completeResolved", () => {
  it("completes with the provider and model selected before enrichment", async () => {
    const r = new ProviderRouter(settings({ utilityBackend: "ollama", ollamaUtilityModel: "qwen3:1.7b" }));
    const selected = r.resolve("utility");
    const complete = vi.spyOn(selected.provider, "complete").mockResolvedValue("{}");

    const result = await r.completeResolved(selected, { system: "sys", user: "note" });

    expect(result.provider).toBe(selected.provider);
    expect(complete).toHaveBeenCalledWith(expect.objectContaining({ model: "qwen3:1.7b" }));
  });

  it("passes the caller's abort signal to the provider's stream", async () => {
    const r = new ProviderRouter(settings({ utilityBackend: "claude" }));
    const stream = vi.spyOn(r.anthropic, "stream").mockImplementation(async (_req, handlers) => handlers.onDone?.("ok"));
    const controller = new AbortController();

    await r.complete("chat", { system: "sys", user: "note", signal: controller.signal });

    expect(stream.mock.calls[0]![0].signal).toBe(controller.signal);
  });

  it("an already-aborted signal rejects without a request", async () => {
    const r = new ProviderRouter(settings({ utilityBackend: "claude" }));
    const stream = vi.spyOn(r.anthropic, "stream");
    const controller = new AbortController();
    controller.abort();

    await expect(r.complete("chat", { system: "sys", user: "note", signal: controller.signal })).rejects.toThrow(/abort/i);
    expect(stream).not.toHaveBeenCalled();
  });

  it("sends no signal when the caller gives none", async () => {
    const r = new ProviderRouter(settings({ utilityBackend: "claude" }));
    const complete = vi.spyOn(r.anthropic, "complete").mockResolvedValue("ok");

    await r.complete("chat", { system: "sys", user: "note" });

    expect("signal" in complete.mock.calls[0]![0]).toBe(false);
  });

  it("attributes provider failures to the pinned sanitized endpoint", async () => {
    const r = new ProviderRouter(settings({ utilityBackend: "custom" }));
    const selected = {
      provider: r.openaiCompat,
      model: "remote-model",
      endpoint: "https://alice:supersecret@models.example.com/v1",
    };
    vi.spyOn(r.openaiCompat, "complete").mockRejectedValue(
      new Error("gateway exploded at https://alice:supersecret@models.example.com/v1"),
    );

    await expect(r.completeResolved(selected, { system: "sys", user: "private note" }))
      .rejects.toThrow(/OpenAI-compatible endpoint at https:\/\/models\.example\.com\/v1.*gateway exploded/i);
    await expect(r.completeResolved(selected, { system: "sys", user: "private note" }))
      .rejects.not.toThrow(/alice|supersecret/i);
  });

  it("identifies a pinned Anthropic gateway on network failure", async () => {
    const r = new ProviderRouter(settings({ utilityBackend: "claude" }));
    vi.spyOn(r.anthropic, "complete").mockRejectedValue(new Error("failed to fetch"));

    await expect(r.completeResolved({
      provider: r.anthropic,
      model: "claude-test",
      endpoint: "https://gateway.example.com/v1",
    }, { system: "sys", user: "private note" })).rejects.toThrow(
      /Anthropic at https:\/\/gateway\.example\.com\/v1/i,
    );
  });

  it("preserves the original provider failure as the attributed error cause", async () => {
    const r = new ProviderRouter(settings({ utilityBackend: "claude" }));
    const original = new Error("failed to fetch");
    vi.spyOn(r.anthropic, "complete").mockRejectedValue(original);

    await expect(r.completeResolved({
      provider: r.anthropic,
      model: "claude-test",
      endpoint: "https://gateway.example.com/v1",
    }, { system: "sys", user: "private note" })).rejects.toMatchObject({ cause: original });
  });
});

describe("ProviderRouter.complete utility privacy boundary", () => {
  it("rejects utility completion before provider I/O when no runtime resolver is installed", async () => {
    const r = new ProviderRouter(settings({ utilityBackend: "claude" }));
    const complete = vi.spyOn(r.anthropic, "complete").mockResolvedValue("unsafe");

    await expect(r.complete("utility", { system: "sys", user: "private note" }))
      .rejects.toThrow(/runtime resolver/i);
    expect(complete).not.toHaveBeenCalled();
  });

  it("uses the runtime resolver's pinned provider and model for utility completion", async () => {
    let requestModel = "";
    const provider: Provider = {
      id: "ollama",
      label: "Approved utility",
      hasCredentials: () => true,
      stream: async () => undefined,
      complete: async (request) => { requestModel = request.model; return "safe"; },
      test: async () => ({ ok: true, detail: "ready" }),
    };
    const r = new ProviderRouter(
      settings({ utilityBackend: "claude" }),
      async () => ({ provider, model: "approved-model", endpoint: "http://192.168.1.24:11434" }),
    );

    const result = await r.complete("utility", { system: "sys", user: "private note" });

    expect(result).toEqual({ text: "safe", provider });
    expect(requestModel).toBe("approved-model");
  });
});

describe("ProviderRouter.localFallback", () => {
  it.each(["missing", "embedding"])("skips a %s Ollama chat model", async (model) => {
    const router = new ProviderRouter(settings({ ollamaModel: model, openaiCompatHost: "http://localhost:1234", openaiCompatModel: "local" }));
    vi.spyOn(router.ollama, "listModels").mockResolvedValue(["embedding:latest"]);
    vi.spyOn(router.ollama, "capabilities").mockResolvedValue(["embedding"]);
    vi.spyOn(router.openaiCompat, "listModels").mockResolvedValue(["local"]);
    expect((await router.localFallback())?.provider).toBe(router.openaiCompat);
  });

  it("requires the configured endpoint ID and accepts Ollama's latest alias", async () => {
    const router = new ProviderRouter(settings({ ollamaModel: "chat", openaiCompatHost: "http://localhost:1234", openaiCompatModel: "missing" }));
    vi.spyOn(router.ollama, "listModels").mockResolvedValue([]);
    vi.spyOn(router.openaiCompat, "listModels").mockResolvedValue(["another"]);
    await expect(router.localFallback()).resolves.toBeNull();
    const local = new ProviderRouter(settings({ ollamaModel: "chat" }));
    vi.spyOn(local.ollama, "listModels").mockResolvedValue(["chat:latest"]);
    vi.spyOn(local.ollama, "capabilities").mockResolvedValue(["completion"]);
    expect((await local.localFallback())?.provider).toBe(local.ollama);
  });

  it("prefers Ollama when reachable", async () => {
    const r = new ProviderRouter(settings({ ollamaModel: "qwen2.5" }));
    vi.spyOn(r.ollama, "listModels").mockResolvedValue(["qwen2.5"]);
    const fb = await r.localFallback();
    expect(fb?.provider.id).toBe("ollama");
    expect(fb?.model).toBe("qwen2.5");
    await expect(r.localAvailable()).resolves.toBe(true);
  });

  it("falls through to the custom endpoint when Ollama is down", async () => {
    const r = new ProviderRouter(settings({ openaiCompatHost: "http://localhost:1234", openaiCompatModel: "mlx-3b" }));
    vi.spyOn(r.ollama, "listModels").mockResolvedValue([]);
    vi.spyOn(r.openaiCompat, "listModels").mockResolvedValue(["mlx-3b"]);
    const fb = await r.localFallback();
    expect(fb?.provider.id).toBe("openai-compat");
    expect(fb?.model).toBe("mlx-3b");
  });

  it("null when neither backend is usable", async () => {
    const r = new ProviderRouter(settings({}));
    vi.spyOn(r.ollama, "listModels").mockResolvedValue([]);
    await expect(r.localFallback()).resolves.toBeNull();
    await expect(r.localAvailable()).resolves.toBe(false);
  });

  it("never treats an unmodeled custom endpoint as a fallback", async () => {
    const r = new ProviderRouter(settings({ openaiCompatHost: "http://localhost:1234", openaiCompatModel: "" }));
    vi.spyOn(r.ollama, "listModels").mockResolvedValue([]);
    await expect(r.localFallback()).resolves.toBeNull();
  });
});

import { CliProvider } from "../../src/providers/cliProvider";
import { claudeBackend } from "../../src/cli/backends/claude";
import { codexBackend } from "../../src/cli/backends/codex";
import { CHOSEN_MODEL } from "../fakes/modelCatalogs";

const cliRuntime = (loggedIn: boolean, method = "claude.ai") => ({
  find: async () => ({ executable: "/usr/local/bin/claude", version: "2.1.257" }),
  probe: async () => ({ loggedIn, method }),
  writeSystemPromptFile: async () => "/tmp/p.md",
  removeFile: async () => undefined,
  spawn: () => { throw new Error("no spawn in router tests"); },
});

describe("ProviderRouter — claude-cli backend", () => {
  it("routes chat to the CLI provider on desktop and flips capabilities.cli once signed in", async () => {
    const r = new ProviderRouter(settings({ chatBackend: "claude-cli", apiKey: "", claudeCodeModel: CHOSEN_MODEL }), undefined, { cliRuntime: cliRuntime(true) });
    expect(r.chatProvider().provider.id).toBe("claude-cli");
    expect(r.chatCapabilities().cli).toBe(false);
    await r.claudeCli.refresh();
    expect(r.chatProvider().provider.id).toBe("claude-cli");
    expect(r.chatCapabilities().cli).toBe(true);
    expect(r.chatProvider().model).toBe(CHOSEN_MODEL);
    expect(r.get("claude-cli")).toBeInstanceOf(CliProvider);
  });
  it("complete(chat) returns the CLI text once signed in", async () => {
    const children: EventEmitter[] = [];
    const runtime = { ...cliRuntime(true), spawn: () => {
      const c = Object.assign(new EventEmitter(), { stdin: { write: () => true, end: () => undefined }, stdout: new EventEmitter(), stderr: new EventEmitter(), kill: () => true });
      children.push(c);
      return c;
    } };
    const cli = new CliProvider(claudeBackend, runtime as never, () => "/vault");
    const r = new ProviderRouter(settings({ chatBackend: "claude-cli", apiKey: "" }), undefined, { cliRuntime: runtime as never, cliProvider: cli });
    await cli.refresh();
    const done = r.complete("chat", { system: "s", user: "hi", maxTokens: 10 });
    await new Promise<void>((res) => setImmediate(res));
    (children[0] as unknown as { stdout: EventEmitter }).stdout.emit("data", Buffer.from('{"type":"result","subtype":"success","result":"cli text","session_id":"s","is_error":false}\n'));
    await expect(done).resolves.toMatchObject({ text: "cli text" });
  });
  it("keeps the explicit desktop CLI provider when signed out (never silently billing the API key), and falls back only when runtime is absent (mobile)", async () => {
    const out = new ProviderRouter(settings({ chatBackend: "claude-cli" }), undefined, { cliRuntime: cliRuntime(false) });
    await out.claudeCli.refresh();
    expect(out.chatProvider().provider.id).toBe("claude-cli");
    expect(out.chatCapabilities().cli).toBe(false);
    const mobile = new ProviderRouter(settings({ chatBackend: "claude-cli" }), undefined, { cliRuntime: null });
    expect(mobile.claudeCli.available()).toBe(false);
    expect(mobile.chatProvider().provider.id).toBe("anthropic");
  });
  it("reports tool capability and capabilities for every backend", async () => {
    const cli = new ProviderRouter(settings({ chatBackend: "claude-cli", apiKey: "" }), undefined, { cliRuntime: cliRuntime(true) });
    await cli.claudeCli.refresh();
    expect(await cli.chatToolCapable()).toBe(true);
    expect(cli.chatCapabilities()).toEqual({ agentActions: true, claudeControls: false, metered: false, local: false, cli: true, cliBackend: "claude-cli" });
    const api = new ProviderRouter(settings({}));
    expect(api.chatCapabilities()).toEqual({ agentActions: true, claudeControls: true, metered: true, local: false, cli: false });
    const local = new ProviderRouter(settings({ chatBackend: "local" }));
    expect(local.chatCapabilities()).toEqual({ agentActions: false, claudeControls: false, metered: false, local: true, cli: false });
  });
  it("keeps a CLI-only model out of API utility, research, and mobile chat", async () => {
    const s = settings({ chatBackend: "claude-cli", claudeCodeModel: "opus[1m]", model: CHOSEN_MODEL, utilityBackend: "claude", researchModel: "claude" });
    const r = new ProviderRouter(s, undefined, { cliRuntime: cliRuntime(true) });
    await r.claudeCli.refresh();
    expect(r.chatProvider().model).toBe("opus[1m]");
    expect(r.resolve("utility")).toEqual({ provider: r.anthropic, model: CHOSEN_MODEL });
    expect(r.researchSelection()).toEqual({ provider: r.anthropic, model: CHOSEN_MODEL });
    const mobile = new ProviderRouter(s, undefined, { isMobile: true });
    expect(mobile.chatProvider()).toEqual({ provider: mobile.anthropic, model: CHOSEN_MODEL });
  });
});

describe("ProviderRouter — codex-cli and opencode-cli backends", () => {
  it("get() returns a distinct CliProvider per backend", () => {
    const r = new ProviderRouter(settings({}));
    expect(r.get("codex-cli")).toBe(r.codexCli);
    expect(r.get("opencode-cli")).toBe(r.opencodeCli);
    expect(r.codexCli).not.toBe(r.claudeCli);
    expect(r.codexCli.id).toBe("codex-cli");
    expect(r.opencodeCli.id).toBe("opencode-cli");
  });
  it("chatProvider() picks codex and agy with their configured models and flips capabilities.cli once signed in", async () => {
    const r = new ProviderRouter(settings({ chatBackend: "codex-cli", codexModel: "gpt-5.1-codex", apiKey: "" }), undefined, { cliRuntime: cliRuntime(true, "ChatGPT") });
    expect(r.chatProvider().provider.id).toBe("codex-cli");
    expect(r.chatCapabilities().cli).toBe(false);
    await r.codexCli.refresh();
    expect(r.chatProvider()).toEqual({ provider: r.codexCli, model: "gpt-5.1-codex" });
    expect(r.chatCapabilities()).toEqual({ agentActions: true, claudeControls: false, metered: false, local: false, cli: true, cliBackend: "codex-cli" });

    const agy = new ProviderRouter(settings({ chatBackend: "agy-cli", agyModel: "gemini-2.5-pro", apiKey: "", mcpEnabled: true }), undefined, { cliRuntime: cliRuntime(true, "Antigravity") });
    await agy.agyCli.refresh();
    expect(agy.get("agy-cli")).toBe(agy.agyCli);
    expect(agy.chatProvider()).toEqual({ provider: agy.agyCli, model: "gemini-2.5-pro" });
    expect(await agy.chatToolCapable()).toBe(false);
    expect(agy.chatCapabilities()).toEqual({ agentActions: false, claudeControls: false, metered: false, local: false, cli: true, cliBackend: "agy-cli" });
  });
  it("chatProvider() stays on opencode-cli with cli:false when signed out on desktop instead of silently using the API key", async () => {
    const r = new ProviderRouter(settings({ chatBackend: "opencode-cli", apiKey: "sk-ant-api-test" }), undefined, { cliRuntime: cliRuntime(false) });
    await r.opencodeCli.refresh();
    expect(r.chatProvider().provider.id).toBe("opencode-cli");
    expect(r.chatCapabilities().cli).toBe(false);
  });
  it("builds providers from the given backend module (labels, sign-in hints)", () => {
    const r = new ProviderRouter(settings({}));
    expect(r.claudeCli.label).toBe(claudeBackend.label);
    expect(r.codexCli.label).toBe(codexBackend.label);
  });
});

describe("ProviderRouter research model", () => {
  it("resolves each researchModel to its provider", () => {
    const base = { chatBackend: "custom" as const, openaiCompatHost: "http://localhost:1234", openaiCompatModel: "oc", ollamaModel: "qwen", model: "claude-sonnet-4-6" };
    const chat = new ProviderRouter(settings({ ...base, researchModel: "chat" })).researchSelection();
    expect(chat?.provider.id).toBe("openai-compat");
    expect(chat?.model).toBe("oc");
    const claude = new ProviderRouter(settings({ ...base, researchModel: "claude" })).researchSelection();
    expect(claude?.provider.id).toBe("anthropic");
    expect(claude?.model).toBe(resolveModelId("claude-sonnet-4-6", ""));
    const local = new ProviderRouter(settings({ ...base, researchModel: "local" })).researchSelection();
    expect(local?.provider.id).toBe("ollama");
    expect(local?.model).toBe("qwen");
    expect(new ProviderRouter(settings({ ...base, researchModel: "off" })).researchSelection()).toBeNull();
  });

  it("labels status for Claude Code and the API", async () => {
    const r = new ProviderRouter(settings({ chatBackend: "claude-cli", apiKey: "", claudeCodeModel: CHOSEN_MODEL, researchModel: "chat" }), undefined, { cliRuntime: cliRuntime(true) });
    expect(r.researchStatus()).toMatchObject({ providerLabel: "Claude Code", available: false });
    await r.claudeCli.refresh();
    expect(r.researchStatus()).toEqual({ model: "chat", providerLabel: "Claude Code", modelId: CHOSEN_MODEL, available: true });
    const api = new ProviderRouter(settings({ researchModel: "claude", model: "claude-sonnet-4-6" }));
    expect(api.researchStatus()).toEqual({ model: "claude", providerLabel: "Claude API", modelId: resolveModelId("claude-sonnet-4-6", ""), available: true });
    expect(new ProviderRouter(settings({ researchModel: "claude", model: "" })).researchStatus()).toMatchObject({ modelId: "", needsModel: true });
    expect(new ProviderRouter(settings({ researchModel: "off" })).researchStatus().model).toBe("off");
  });
});

describe("ProviderRouter.classifierSelection", () => {
  it("utility backend returns exactly the utility selection (no second path)", async () => {
    const r0 = settings({ classifierBackend: "utility", classifierModel: "ignored" });
    const pinned = { provider: new ProviderRouter(r0).ollama, model: "pinned" };
    const resolver = vi.fn(async () => pinned);
    const r = new ProviderRouter(r0, resolver);
    expect(await r.classifierSelection({ isMobile: false })).toBe(pinned);
    expect(resolver).toHaveBeenCalledTimes(1);
  });

  it("utility backend surfaces the utility resolver rejection", async () => {
    const r = new ProviderRouter(settings({ classifierBackend: "utility" }), async () => { throw new Error("gated"); });
    await expect(r.classifierSelection({ isMobile: true })).rejects.toThrow("gated");
  });

  it("ollama uses classifierModel when set, else the utility model, else the chat model", async () => {
    const base = { classifierBackend: "ollama" as const, ollamaModel: "chat", ollamaUtilityModel: "util" };
    const set = new ProviderRouter(settings({ ...base, classifierModel: "  big:7b " }));
    expect((await set.classifierSelection({ isMobile: false })).model).toBe("big:7b");
    const util = new ProviderRouter(settings(base));
    expect((await util.classifierSelection({ isMobile: false })).model).toBe("util");
    const chat = new ProviderRouter(settings({ ...base, ollamaUtilityModel: "" }));
    const sel = await chat.classifierSelection({ isMobile: false });
    expect(sel.model).toBe("chat");
    expect(sel.provider.id).toBe("ollama");
  });

  it("custom uses classifierModel or the endpoint model", async () => {
    const base = { classifierBackend: "custom" as const, openaiCompatHost: "http://localhost:1234", openaiCompatModel: "mlx" };
    expect((await new ProviderRouter(settings(base)).classifierSelection({ isMobile: false })).model).toBe("mlx");
    const sel = await new ProviderRouter(settings({ ...base, classifierModel: "other" })).classifierSelection({ isMobile: false });
    expect(sel.model).toBe("other");
    expect(sel.provider.id).toBe("openai-compat");
  });

  it("ollama/custom never fall back to Claude: mobile loopback and invalid hosts throw", async () => {
    const mobileLoop = new ProviderRouter(settings({ classifierBackend: "ollama", ollamaHost: "http://localhost:11434" }));
    await expect(mobileLoop.classifierSelection({ isMobile: true })).rejects.toBeInstanceOf(UtilityUnavailableError);
    const invalid = new ProviderRouter(settings({ classifierBackend: "custom", openaiCompatHost: "" }));
    await expect(invalid.classifierSelection({ isMobile: false })).rejects.toBeInstanceOf(UtilityUnavailableError);
  });

  it("mobile with a LAN host is allowed", async () => {
    const r = new ProviderRouter(settings({ classifierBackend: "ollama", ollamaHost: "http://192.168.1.5:11434" }));
    expect((await r.classifierSelection({ isMobile: true })).endpoint).toBe("http://192.168.1.5:11434");
  });
});

describe("ProviderRouter.selectionRunsLocally", () => {
  it("judges the host the provider was built with, not the live settings string", async () => {
    const o = settings({ classifierBackend: "ollama", ollamaHost: "https://ollama.remote.example" });
    const r = new ProviderRouter(o);
    o.ollamaHost = "http://localhost:11434";
    const selection = await r.classifierSelection({ isMobile: false });
    expect(r.selectionRunsLocally(selection)).toBe(false);
    expect(selection.endpoint).toBe("https://ollama.remote.example");
  });

  it("true for a loopback or private-range literal on this router's own provider", async () => {
    const loop = new ProviderRouter(settings({ classifierBackend: "ollama", ollamaHost: "http://localhost:11434" }));
    expect(loop.selectionRunsLocally(await loop.classifierSelection({ isMobile: false }))).toBe(true);
    const lan = new ProviderRouter(settings({ classifierBackend: "custom", openaiCompatHost: "http://10.0.0.4:1234" }));
    expect(lan.selectionRunsLocally(await lan.classifierSelection({ isMobile: false }))).toBe(true);
  });

  it("false for a host name that merely looks local and for remote hosts", async () => {
    const fake = new ProviderRouter(settings({ classifierBackend: "custom", openaiCompatHost: "https://127.example.com/v1" }));
    expect(fake.selectionRunsLocally(await fake.classifierSelection({ isMobile: false }))).toBe(false);
    const remote = new ProviderRouter(settings({ classifierBackend: "custom", openaiCompatHost: "https://models.example.com/v1" }));
    expect(remote.selectionRunsLocally(await remote.classifierSelection({ isMobile: false }))).toBe(false);
  });

  it("false for a selection from another router instance and for the Anthropic provider", async () => {
    const o = settings({ classifierBackend: "ollama", ollamaHost: "http://localhost:11434" });
    const a = new ProviderRouter(o);
    const b = new ProviderRouter(o);
    expect(a.selectionRunsLocally(await b.classifierSelection({ isMobile: false }))).toBe(false);
    expect(a.selectionRunsLocally({ provider: a.anthropic, model: "m", endpoint: "http://localhost:1" })).toBe(false);
  });
});

describe("ProviderRouter.completeResolved with an abort signal", () => {
  it("streams, and rejects at once on abort even when the provider ignores the signal", async () => {
    const r = new ProviderRouter(settings({}));
    const stream = vi.spyOn(r.anthropic, "stream").mockImplementation(() => new Promise<void>(() => undefined));
    const complete = vi.spyOn(r.anthropic, "complete").mockImplementation(() => new Promise<string>(() => undefined));
    const controller = new AbortController();
    const run = r.complete("chat", { system: "sys", user: "note", signal: controller.signal });
    await vi.waitFor(() => expect(stream).toHaveBeenCalled(), { timeout: 500 });
    controller.abort();
    await expect(run).rejects.toThrow(/abort/i);
    expect(stream.mock.calls[0]![0].signal).toBe(controller.signal);
    expect(complete).not.toHaveBeenCalled();
  }, 3000);

  it("accumulates the streamed text", async () => {
    const r = new ProviderRouter(settings({}));
    vi.spyOn(r.anthropic, "stream").mockImplementation(async (_req, handlers) => {
      handlers.onText("Hel");
      handlers.onText("lo");
      handlers.onDone?.("Hello");
    });
    const result = await r.complete("chat", { system: "sys", user: "note", signal: new AbortController().signal });
    expect(result.text).toBe("Hello");
  });

  it("rejects with the provider's stream error, attributed", async () => {
    const r = new ProviderRouter(settings({}));
    vi.spyOn(r.anthropic, "stream").mockImplementation(async (_req, handlers) => {
      handlers.onError?.(new Error("overloaded"));
    });
    await expect(r.complete("chat", { system: "sys", user: "note", signal: new AbortController().signal })).rejects.toThrow(/overloaded/);
  });
});
