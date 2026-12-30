import { beforeEach, describe, expect, it, vi } from "vitest";

const { requestUrlMock } = vi.hoisted(() => ({ requestUrlMock: vi.fn() }));
vi.mock("obsidian", async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), requestUrl: requestUrlMock }));

import { AnthropicProvider } from "../src/providers/anthropic";
import { buildModelCatalogs } from "../src/composition/models";
import { modelLabel } from "../src/claude/models";
import { DEFAULT_SETTINGS } from "../src/types";
import { ProviderRouter } from "../src/providers/router";
import { ModelCatalog, UNREPORTED, type ModelInfo } from "../src/models/catalog";
import { MODELS_API_RESPONSE } from "./fakes/modelsApi";
import { ModelCatalogSource } from "../src/view/chat/modelCatalog";
import { mobileModelChoices } from "../src/view/mobileModelChoices";
import type { ComposerHost } from "../src/view/chat/hosts";

const apiResponse = {
  data: [
    { type: "model", id: "claude-sonnet-5-5", display_name: "Sonnet 5.5 (api name)", created_at: "2026-06-01T00:00:00Z" },
    { type: "model", id: "claude-brand-new-7", display_name: "Claude Brand New 7", created_at: "2026-11-01T00:00:00Z" },
  ],
  has_more: false,
};

function rig(over: { chatBackend?: "auto" | "claude" | "claude-cli"; apiKey?: string; baseUrl?: string; device?: Map<string, unknown> } = {}) {
  const settings = { ...structuredClone(DEFAULT_SETTINGS), chatBackend: over.chatBackend ?? "claude", apiKey: over.apiKey ?? "sk-ant-api-one", baseUrl: over.baseUrl ?? "" };
  const device = over.device ?? new Map<string, unknown>();
  const app = { loadLocalStorage: (key: string) => device.get(key) ?? null, saveLocalStorage: (key: string, data: unknown) => void device.set(key, data) };
  const state = { provider: null as AnthropicProvider | null };
  const build = (): AnthropicProvider => new AnthropicProvider({ mode: "apiKey", apiKey: settings.apiKey, oauthToken: "", baseUrl: settings.baseUrl, env: {} });
  const host = { app, settings, router: () => ({ anthropic: (state.provider = build()), ollama: { listModels: async () => [] } }) };
  const catalogs = buildModelCatalogs(host as never);
  return { settings, registry: catalogs.claude, host: { ...host, modelCatalogs: () => catalogs }, device };
}

const values = (source: ModelCatalogSource, backend: string): string[] =>
  source.snapshot().find((g) => g.backend === backend)!.choices.map((c) => c.value);

beforeEach(() => requestUrlMock.mockReset());

describe("Claude models from the Models API", () => {
  it("drops previously advertised models immediately on a credential change even if refresh fails", async () => {
    const { registry, settings } = rig();
    requestUrlMock.mockResolvedValueOnce({ status: 200, json: apiResponse, text: "" });
    await registry.refresh();
    expect(registry.models()).toHaveLength(2);
    settings.apiKey = "other";
    requestUrlMock.mockRejectedValueOnce(new Error("offline"));
    const changed = registry.refresh();
    expect(registry.models()).toEqual([]);
    expect(await changed).toBe(true);
    expect(registry.models()).toEqual([]);
  });

  it("lists exactly the one model its source reports, and nothing before it answers", async () => {
    requestUrlMock.mockResolvedValue({ status: 200, json: { data: [apiResponse.data[1]] }, text: "" });
    const { registry } = rig();
    await registry.refresh();
    expect(registry.models()).toEqual([{ id: "claude-brand-new-7", label: "Claude Brand New 7" }]);
    expect(rig().registry.models()).toEqual([]);
  });

  it("offers an id that exists only in the fetched list, labelled by display name", async () => {
    requestUrlMock.mockResolvedValue({ status: 200, json: apiResponse, text: "" });
    const { settings, registry, host } = rig();
    const source = new ModelCatalogSource(host as unknown as ComposerHost, () => settings.model, false);
    expect(values(source, "claude")).not.toContain("claude:claude-brand-new-7");
    const update = vi.fn();
    await source.refresh(update);
    expect(values(source, "claude")).toContain("claude:claude-brand-new-7");
    const choice = source.snapshot().find((g) => g.backend === "claude")!.choices.find((c) => c.value === "claude:claude-brand-new-7");
    expect(choice?.label).toBe("Claude Brand New 7");
    expect(source.snapshot().find((g) => g.backend === "claude")!.choices.find((c) => c.value === "claude:claude-sonnet-5-5")?.label).toBe("Sonnet 5.5 (api name)");
    expect(update).toHaveBeenCalled();
    expect(modelLabel("claude-brand-new-7", registry.models())).toBe("Claude Brand New 7");
    expect(mobileModelChoices({ ollamaModels: [], configuredOllamaModel: "", openaiCompatHost: "", openaiCompatModel: "", claudeModels: registry.models() }).map((c) => c.value)).toContain("claude-brand-new-7");
  });

  it("offers only the chosen model when the fetch fails, and says so", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      requestUrlMock.mockResolvedValue({ status: 500, json: {}, text: "boom" });
      const { settings, registry, host } = rig();
      settings.model = "claude-chosen-1";
      const source = new ModelCatalogSource(host as unknown as ComposerHost, () => settings.model, false);
      const failed = vi.fn();
      await source.refresh(() => {}, failed);
      expect(values(source, "claude")).toEqual(["claude:claude-chosen-1"]);
      expect(failed).toHaveBeenCalledOnce();
      vi.setSystemTime(Date.now() + 10 * 60_000);
      requestUrlMock.mockRejectedValue(new Error("offline"));
      await registry.refresh();
      expect(registry.models()).toEqual([]);
      vi.setSystemTime(Date.now() + 10 * 60_000);
      requestUrlMock.mockResolvedValue({ status: 200, json: { unexpected: true }, text: "" });
      await registry.refresh();
      expect(registry.models()).toEqual([]);
      expect(requestUrlMock).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each<[string, () => Promise<ModelInfo[]>]>([
    ["rejects", async () => { throw new Error("offline"); }],
    ["reports no models", async () => []],
  ])("asks a source that %s once per staleness window and again after the identity changes", async (_case, answer) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      let identity = "one";
      const list = vi.fn(answer);
      const catalog = new ModelCatalog({ source: { identity: () => identity, scope: () => "endpoint", list } });
      for (let turn = 0; turn < 3; turn++) expect(await catalog.refresh(true)).toBe(false);
      expect(list).toHaveBeenCalledTimes(1);
      vi.setSystemTime(Date.now() + 10 * 60_000);
      await catalog.refresh(true);
      expect(list).toHaveBeenCalledTimes(2);
      identity = "two";
      await catalog.refresh(true);
      expect(list).toHaveBeenCalledTimes(3);
      identity = "one";
      await catalog.refresh(true);
      expect(list).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not request models without a credential or on the Claude Code backend", async () => {
    const none = rig({ apiKey: "" });
    expect(await none.registry.refresh()).toBe(false);
    const cli = rig({ chatBackend: "claude-cli" });
    expect(await cli.registry.refresh()).toBe(false);
    expect(requestUrlMock).not.toHaveBeenCalled();
    expect(cli.registry.models()).toEqual([]);
  });

  it("asks a local source on every refresh, takes an empty answer as its list and keeps the last list when it fails", async () => {
    const { settings, host } = rig();
    const ollama = vi.fn(async (): Promise<string[]> => ["one"]);
    const endpoint = vi.fn(async () => ["served"]);
    const codex = vi.fn(async () => [{ id: "c", label: "C" }]);
    const catalogs = buildModelCatalogs({ ...host, router: () => ({ ...host.router(), ollama: { listModels: ollama }, openaiCompat: { listModels: endpoint }, codexCli: { available: () => true, listModels: codex } }) } as never);
    const refresh = async () => { await Promise.all(Object.values(catalogs).map((catalog) => catalog.refresh())); };
    await refresh();
    expect(catalogs.local.models()).toEqual([{ id: "one", label: "one" }]);
    expect(catalogs["codex-cli"].models()).toEqual([{ id: "c", label: "C" }]);
    expect(endpoint).not.toHaveBeenCalled();

    settings.openaiCompatHost = "http://model.example";
    ollama.mockResolvedValue([]);
    codex.mockRejectedValue(new Error("not found"));
    await refresh();
    expect(catalogs.local.models()).toEqual([]);
    expect(catalogs.local.unavailable()).toBe(false);
    expect(catalogs.custom.models()).toEqual([{ id: "served", label: "served" }]);
    expect(catalogs["codex-cli"].models()).toEqual([{ id: "c", label: "C" }]);
    expect(catalogs["codex-cli"].unavailable()).toBe(true);
    settings.openaiCompatHost = "http://other.example";
    expect(catalogs.custom.models()).toEqual([]);
  });

  it("lists what Claude Code reports while it answers chat, and only then", async () => {
    const { settings, host } = rig({ chatBackend: "claude-cli" });
    const listModels = vi.fn(async () => [{ id: "code-model", label: "Code model" }]);
    const catalogs = buildModelCatalogs({ ...host, router: () => ({ ...host.router(), claudeCli: { available: () => true, listModels } }) } as never);
    await catalogs["claude-cli"].refresh();
    expect(catalogs["claude-cli"].models()).toEqual([{ id: "code-model", label: "Code model" }]);
    settings.chatBackend = "claude";
    expect(await catalogs["claude-cli"].refresh()).toBe(false);
    expect(catalogs["claude-cli"].models()).toEqual([]);
    expect(requestUrlMock).not.toHaveBeenCalled();
  });

  it("proves a credential by listing models while none is chosen, and refuses to send without one", async () => {
    const { settings } = rig();
    const { anthropic } = new ProviderRouter(settings);
    requestUrlMock.mockResolvedValueOnce({ status: 200, json: apiResponse, text: "" });
    expect(await anthropic.test()).toMatchObject({ ok: true, detail: expect.stringContaining("Choose a model") });
    requestUrlMock.mockResolvedValueOnce({ status: 401, json: {}, text: JSON.stringify({ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } }) });
    expect(await anthropic.test()).toMatchObject({ ok: false, detail: expect.stringContaining("invalid x-api-key") });
    requestUrlMock.mockResolvedValueOnce({ status: 404, json: {}, text: "" });
    expect(await anthropic.test()).toMatchObject({ ok: false, detail: expect.stringContaining("custom model id") });
    expect(requestUrlMock.mock.calls.map(([request]) => request.method)).toEqual(["GET", "GET", "GET"]);
    await expect(anthropic.complete({ system: "", messages: [], model: "", maxTokens: 1 })).rejects.toThrow("No Claude model selected");
    expect(requestUrlMock).toHaveBeenCalledTimes(3);
  });

  it("fetches once per credential and again after the credential changes", async () => {
    requestUrlMock.mockResolvedValue({ status: 200, json: apiResponse, text: "" });
    const { settings, registry } = rig();
    expect(await registry.refresh()).toBe(true);
    expect(await registry.refresh()).toBe(false);
    expect(requestUrlMock).toHaveBeenCalledTimes(1);
    settings.apiKey = "sk-ant-api-two";
    expect(await registry.refresh()).toBe(true);
    expect(requestUrlMock).toHaveBeenCalledTimes(2);
    expect(requestUrlMock.mock.calls[1]![0]).toMatchObject({ method: "GET", url: "https://api.anthropic.com/v1/models?limit=1000", headers: expect.objectContaining({ "x-api-key": "sk-ant-api-two" }) });
    settings.apiKey = "";
    await registry.refresh();
    expect(registry.models()).toEqual([]);
  });

  it("asks again once the list is stale, so a model released mid-session appears", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-12-20T12:00:00Z"));
      requestUrlMock.mockResolvedValue({ status: 200, json: apiResponse, text: "" });
      const { registry } = rig();
      expect(await registry.refresh()).toBe(true);
      const released = { ...apiResponse, data: [...apiResponse.data, { type: "model", id: "claude-later-8", display_name: "Claude Later 8", created_at: "2026-12-21T00:00:00Z" }] };
      requestUrlMock.mockResolvedValue({ status: 200, json: released, text: "" });
      expect(await registry.refresh()).toBe(false);
      expect(registry.models().map((m) => m.id)).not.toContain("claude-later-8");
      vi.setSystemTime(new Date("2026-12-21T12:00:00Z"));
      expect(await registry.refresh()).toBe(true);
      expect(registry.models().map((m) => m.id)).toContain("claude-later-8");
      expect(await registry.refresh()).toBe(false);
      expect(requestUrlMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([500, 200])("keeps the last list after a status %i response with no models and asks again a window later", async status => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      requestUrlMock.mockResolvedValue({ status: 200, json: apiResponse, text: "" });
      const { registry } = rig();
      expect(await registry.refresh()).toBe(true);
      const cached = registry.models();
      vi.setSystemTime(Date.now() + 10 * 60_000);
      requestUrlMock.mockResolvedValueOnce({ status, json: { data: [] }, text: "" });
      expect(await registry.refresh()).toBe(false);
      expect(registry.models()).toBe(cached);

      vi.setSystemTime(Date.now() + 10 * 60_000);
      const released = { type: "model", id: "claude-later-8", display_name: "Claude Later 8" };
      requestUrlMock.mockResolvedValue({ status: 200, json: { data: [...apiResponse.data, released] }, text: "" });
      expect(await registry.refresh()).toBe(true);
      expect(registry.models()).toContainEqual({ id: released.id, label: released.display_name });
      expect(requestUrlMock).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports the window and request fields of a fetched model", async () => {
    requestUrlMock.mockResolvedValue({ status: 200, json: MODELS_API_RESPONSE, text: "" });
    const { registry } = rig();
    expect(registry.capabilities("claude-haiku-5-5")).toBe(UNREPORTED);
    expect(await registry.refresh()).toBe(true);
    expect(registry.models().map((m) => m.id)).toContain("claude-haiku-5-5");
    expect(registry.capabilities("claude-haiku-5-5")).toEqual({ temperature: false, thinking: "adaptive", effortLevels: ["low", "medium", "high", "xhigh", "max"], thinkingOff: "disabled" });
    expect(registry.contextWindow("claude-haiku-5-5")).toBe(1_000_000);
    expect(registry.contextWindow("claude-haiku-4-5")).toBe(200_000);
  });

  it("keeps the reported fields on the device for the same endpoint, and the picker list per credential", async () => {
    requestUrlMock.mockResolvedValue({ status: 200, json: MODELS_API_RESPONSE, text: "" });
    const first = rig();
    await first.registry.refresh();
    requestUrlMock.mockReset();
    const restarted = rig({ apiKey: "sk-ant-api-two", device: first.device });
    expect(restarted.registry.capabilities("claude-opus-5-6").thinking).toBe("always");
    expect(restarted.registry.models()).toEqual([]);
    expect(restarted.registry.label("claude-haiku-4-5")).toBe("Claude Haiku 4.5");
    const gateway = rig({ baseUrl: "https://gateway.test", device: first.device });
    expect(gateway.registry.capabilities("claude-opus-5-6")).toBe(UNREPORTED);
    expect(requestUrlMock).not.toHaveBeenCalled();
  });

  it("a router built on the catalog sends the reported off switch and pings the selected model", async () => {
    requestUrlMock.mockResolvedValue({ status: 200, json: MODELS_API_RESPONSE, text: "" });
    const { registry, settings } = rig();
    await registry.refresh();
    settings.model = "claude-sonnet-5-5";
    const router = new ProviderRouter(settings, undefined, { modelCapabilities: (id) => registry.capabilities(id) });
    requestUrlMock.mockReset();
    requestUrlMock.mockResolvedValue({ status: 200, json: { content: [{ type: "text", text: "ok" }] }, text: "" });
    expect((await router.anthropic.test()).ok).toBe(true);
    await router.anthropic.complete({ system: "", messages: [{ role: "user", content: "hi" }], model: "claude-sonnet-5-5", maxTokens: 64, thinking: { type: "disabled" } });
    const [ping, utility] = requestUrlMock.mock.calls.map(([options]) => JSON.parse((options as { body: string }).body) as Record<string, unknown>);
    expect(ping).toMatchObject({ model: "claude-sonnet-5-5", max_tokens: 1 });
    expect(utility!.thinking).toEqual({ type: "between_tools" });
  });

  it("discovers Claude utility capabilities on a local chat backend only when work is routed to Claude", async () => {
    const { registry, settings } = rig({ chatBackend: "claude-cli" });
    settings.model = "claude-haiku-4-5-20251001";
    settings.utilityBackend = "claude";
    const router = new ProviderRouter(settings, undefined, {
      modelCapabilities: id => registry.capabilities(id),
      refreshModelCatalog: () => registry.refresh(true),
    });
    expect(await registry.refresh()).toBe(false);
    expect(requestUrlMock).not.toHaveBeenCalled();
    requestUrlMock.mockResolvedValueOnce({ status: 200, json: MODELS_API_RESPONSE, text: "" });
    requestUrlMock.mockResolvedValueOnce({ status: 200, json: { content: [{ type: "text", text: "ok" }] }, text: "" });

    const selection = router.resolveUtilityForRuntime({ isMobile: false });
    if (selection.state !== "configured-provider") throw new Error(`Unexpected utility route: ${selection.state}`);
    await expect(router.completeResolved(selection, { system: "", user: "Summarize", thinking: { type: "disabled" } })).resolves.toMatchObject({ text: "ok" });

    expect(requestUrlMock.mock.calls.map(([request]) => request.method)).toEqual(["GET", "POST"]);
    expect(JSON.parse(requestUrlMock.mock.calls[1]![0].body)).toMatchObject({ temperature: 0, thinking: { type: "disabled" } });
  });
});
