import { describe, expect, it, vi } from "vitest";
import {
  commitSettingsWithRollback,
  connectCliProvider,
  testAndCommitProvider,
} from "../../src/onboarding/providerSetupController";
import { ConnectionController } from "../../src/providers/connection";
import { secretIdFor } from "../../src/secrets/store";
import { DEFAULT_SETTINGS, type PluginSettings } from "../../src/types";

function makeStore() {
  const map = new Map<string, string>();
  return {
    available: () => true,
    get: (id: string) => map.get(id) ?? null,
    set: (id: string, value: string) => {
      map.set(id, value);
      return true;
    },
  };
}

describe("providerSetupController", () => {
  it("rolls back both the CLI model draft and previous chatBackend when saveSettings fails", async () => {
    const settings: PluginSettings = {
      ...structuredClone(DEFAULT_SETTINGS),
      chatBackend: "claude",
      agyModel: "gemini-2.5-flash",
    };
    const store = makeStore();
    const saveSettings = vi.fn(async () => undefined);
    const connection = new ConnectionController({
      settings: () => settings,
      store,
      save: saveSettings,
      test: async () => ({ ok: true, detail: "Connected" }),
    });

    // 1st save succeeds (inside connection.connect setting chatBackend = agy-cli)
    // 2nd save rejects (persisting agyModel draft)
    // 3rd save succeeds (persisting rollback)
    saveSettings
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("Disk full"))
      .mockResolvedValueOnce(undefined);

    await expect(
      connectCliProvider(
        { settings: () => settings, saveSettings, connection: () => connection },
        { id: "agy-cli", draftModel: "gemini-2.5-pro", canCommit: () => true },
      ),
    ).rejects.toThrow("Disk full");

    expect(settings.agyModel).toBe("gemini-2.5-flash");
    expect(settings.chatBackend).toBe("claude");
    expect(saveSettings).toHaveBeenCalledTimes(3);
  });

  it("restores previous openaiCompatKey in secret storage when saveSettings rejects", async () => {
    const settings: PluginSettings = {
      ...structuredClone(DEFAULT_SETTINGS),
      chatBackend: "claude",
      openaiCompatHost: "http://old:1234",
      openaiCompatModel: "old-model",
      openaiCompatKey: "old-secret",
    };
    const store = makeStore();
    const keyId = secretIdFor("openaiCompatKey");
    store.set(keyId, "old-secret");

    const saveSettings = vi.fn(async () => undefined);
    saveSettings.mockImplementationOnce(async () => {
      store.set(keyId, settings.openaiCompatKey);
      throw new Error("Quota exceeded");
    });

    await expect(
      commitSettingsWithRollback(
        { settings: () => settings, saveSettings, secrets: () => store },
        { openaiCompatHost: "http://new:1234", openaiCompatKey: "new-secret", chatBackend: "custom" },
      ),
    ).rejects.toThrow("Quota exceeded");

    expect(settings.openaiCompatHost).toBe("http://old:1234");
    expect(settings.openaiCompatKey).toBe("old-secret");
    expect(settings.chatBackend).toBe("claude");
    expect(store.get(keyId)).toBe("old-secret");
    expect(saveSettings).toHaveBeenCalledTimes(2);
  });

  it("rejects commit when settings mutated concurrently while testing the candidate", async () => {
    const settings: PluginSettings = {
      ...structuredClone(DEFAULT_SETTINGS),
      chatBackend: "claude",
      ollamaHost: "http://127.0.0.1:11434",
      ollamaModel: "llama3.1",
    };
    const store = makeStore();
    const saveSettings = vi.fn(async () => undefined);
    const connection = new ConnectionController({
      settings: () => settings,
      store,
      save: saveSettings,
      test: async () => ({ ok: true, detail: "Connected" }),
    });

    const result = await testAndCommitProvider(
      {
        settings: () => settings,
        saveSettings,
        connection: () => connection,
        secrets: () => store,
        testCandidate: async () => {
          settings.ollamaHost = "http://concurrent-change:11434";
          return { ok: true, detail: "Ollama ready" };
        },
      },
      {
        candidateOverrides: { ollamaHost: "http://new:11434", ollamaModel: "qwen2.5" },
        backend: "local",
        canCommit: () => true,
      },
    );

    expect(result).toEqual({
      ok: false,
      aborted: false,
      detail: "The connection changed while checking it. Try again.",
    });
    expect(saveSettings).not.toHaveBeenCalled();
    expect(settings.chatBackend).toBe("claude");
  });
});
