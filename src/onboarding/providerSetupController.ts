// Pure commit/rollback helpers for the Provider Setup Wizard modal.
// Keeps settings mutation, secret-store rollback, and concurrent-edit checks
// testable without DOM or Obsidian imports.

import type { ConnectionController } from "../providers/connection";
import { ProviderRouter, type CliBackendId } from "../providers/router";
import type { ProviderStatus } from "../providers/types";
import { secretIdFor, type SecretStore } from "../secrets/store";
import type { PluginSettings } from "../types";

export interface ProviderSetupControllerDeps {
  settings(): PluginSettings;
  saveSettings(): Promise<void>;
  connection(): ConnectionController;
  secrets(): SecretStore;
  testCandidate?(candidate: PluginSettings): Promise<ProviderStatus>;
  isDeviceModelCached?(modelId: string): Promise<boolean>;
}

export type SetupActionResult =
  | { ok: true }
  | { ok: false; aborted: true }
  | { ok: false; aborted: false; detail: string };

/**
 * Applies `changes` to the live settings object and persists via `saveSettings()`.
 * Rejects concurrent edits when `current` or any targeted field changed from `previous`.
 * On save failure, restores `previous` settings and (when modified) the previous
 * `openaiCompatKey` secret-store entry before rethrowing.
 */
export async function commitSettingsWithRollback(
  deps: Pick<ProviderSetupControllerDeps, "settings" | "saveSettings" | "secrets">,
  changes: Partial<PluginSettings>,
  snapshot?: { target: PluginSettings; previous: Record<string, unknown> },
): Promise<SetupActionResult> {
  const current = deps.settings();
  const keys = Object.keys(changes) as Array<keyof PluginSettings>;
  const target = snapshot?.target ?? current;
  const previous = snapshot?.previous ?? Object.fromEntries(keys.map((key) => [key, current[key]]));

  if (current !== target || keys.some((key) => current[key] !== previous[key])) {
    return { ok: false, aborted: false, detail: "The connection changed while checking it. Try again." };
  }

  const store = deps.secrets();
  const keyId = secretIdFor("openaiCompatKey");
  const restoreKey = changes.openaiCompatKey !== undefined && store.available();
  const storedBefore = restoreKey ? store.get(keyId) ?? "" : "";

  Object.assign(current, changes);
  try {
    await deps.saveSettings();
  } catch (error) {
    Object.assign(current, previous);
    const restoredSettings = await deps.saveSettings().then(() => true, () => false);
    if (restoreKey && (store.get(keyId) ?? "") !== storedBefore && !store.set(keyId, storedBefore)) {
      throw new Error("Could not restore the previous endpoint key. Check Obsidian secret storage.", { cause: error });
    }
    if (!restoredSettings) {
      throw new Error("Could not save or restore the connection settings. Check storage and retry.", { cause: error });
    }
    throw error;
  }
  return { ok: true };
}

/** Tests a candidate provider configuration and commits it with rollback safety. */
export async function testAndCommitProvider(
  deps: ProviderSetupControllerDeps,
  params: {
    candidateOverrides: Partial<PluginSettings>;
    backend: PluginSettings["chatBackend"];
    canCommit: () => boolean;
  },
): Promise<SetupActionResult> {
  const target = deps.settings();
  const changes: Partial<PluginSettings> = { ...params.candidateOverrides, chatBackend: params.backend };
  const keys = Object.keys(changes) as Array<keyof PluginSettings>;
  const previous = Object.fromEntries(keys.map((key) => [key, target[key]]));
  const candidate: PluginSettings = { ...target, ...changes };

  const res = deps.testCandidate
    ? await deps.testCandidate(candidate)
    : await (() => {
        const router = new ProviderRouter(candidate);
        if (candidate.chatBackend === "local") return router.ollama.test(candidate.ollamaModel);
        if (candidate.chatBackend === "custom") return router.openaiCompat.test(candidate.openaiCompatModel);
        return router.device.test();
      })();

  if (!params.canCommit()) return { ok: false, aborted: true };
  if (!res.ok) return { ok: false, aborted: false, detail: res.detail };

  if (params.backend === "device" && deps.isDeviceModelCached) {
    const cached = await deps.isDeviceModelCached(candidate.deviceChatModel);
    if (!params.canCommit()) return { ok: false, aborted: true };
    if (!cached) {
      return {
        ok: false,
        aborted: false,
        detail: "In Companion settings → Connection, choose On-device GPU as the chat backend, then select and download this model.",
      };
    }
  }

  return commitSettingsWithRollback(deps, changes, { target, previous });
}

export function cliModelSettingKey(id: Exclude<CliBackendId, "claude-cli">): "codexModel" | "agyModel" | "opencodeModel" | "acpModel" {
  return id === "acp-cli" ? "acpModel" : id === "codex-cli" ? "codexModel" : id === "agy-cli" ? "agyModel" : "opencodeModel";
}

/**
 * Connects a CLI provider and commits an optional model draft with rollback:
 * if saving the model draft fails, both the model field and previous `chatBackend`
 * are restored before rethrowing.
 */
export async function connectCliProvider(
  deps: Pick<ProviderSetupControllerDeps, "settings" | "saveSettings" | "connection">,
  params: {
    id: CliBackendId;
    draftModel?: string;
    canCommit: () => boolean;
  },
): Promise<SetupActionResult> {
  const settingsBefore = deps.settings();
  const previousBackend = settingsBefore.chatBackend;
  const modelKey = params.id === "claude-cli" ? null : cliModelSettingKey(params.id);
  const previousModel = modelKey ? settingsBefore[modelKey] : undefined;

  const res = await deps.connection().connect({ backend: params.id, canCommit: params.canCommit });
  if (!params.canCommit()) return { ok: false, aborted: true };
  if (!res.ok) return { ok: false, aborted: false, detail: res.detail };

  if (modelKey && params.draftModel !== undefined) {
    const current = deps.settings();
    current[modelKey] = params.draftModel;
    try {
      await deps.saveSettings();
    } catch (error) {
      current[modelKey] = previousModel ?? "";
      current.chatBackend = previousBackend;
      const restored = await deps.saveSettings().then(() => true, () => false);
      if (!restored) {
        throw new Error("Could not save or restore the CLI settings. Check storage and retry.", { cause: error });
      }
      throw error;
    }
  }
  return { ok: true };
}
