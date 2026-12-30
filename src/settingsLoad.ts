// Pure persisted-data → settings resolution, split out of main.ts so it is
// unit-testable without an Obsidian app.

import { DEFAULT_SETTINGS, type PluginSettings } from "./types";

/** Merge the `settings` object of data.json over defaults. */
export function resolveSettings(raw: { settings?: Partial<PluginSettings> } | null): PluginSettings {
  const stored = raw?.settings ?? {};
  const backend = stored.utilityBackend;
  const hasUtilityBackend = backend === "claude" || backend === "ollama" || backend === "custom";
  const consent = stored.sourceCaptureConsent ?? DEFAULT_SETTINGS.sourceCaptureConsent;
  return {
    ...DEFAULT_SETTINGS,
    ...stored,
    acpCommand: "",
    utilityBackend: hasUtilityBackend ? backend : DEFAULT_SETTINGS.utilityBackend,
    sourceCaptureConsent: !hasUtilityBackend && consent === "allow" ? "ask" : consent,
    context: { ...DEFAULT_SETTINGS.context, ...(stored.context ?? {}) },
  };
}
