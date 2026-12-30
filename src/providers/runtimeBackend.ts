import { chatHosts } from "../integrations/hosts";
import type { PluginSettings } from "../types";

/** Runtime view of a synced preference; never rewrites desktop settings. */
export function chatBackendForRuntime(backend: PluginSettings["chatBackend"], isMobile: boolean): PluginSettings["chatBackend"] {
  return isMobile && backend.endsWith("-cli") ? "claude" : backend;
}

export function chatBackendOptions(isMobile: boolean): Record<string, string> {
  return {
    claude: "Claude only",
    device: "On-device GPU · inside Obsidian",
    ...(!isMobile
      ? Object.fromEntries(chatHosts().map((host) => [host.chat.id, `${host.label} — ${host.chat.protocol ? "a command you choose" : "your subscription"} (desktop)`]))
      : {}),
    auto: "Auto (Claude, fall back to local)",
    local: isMobile ? "Ollama endpoint" : "Local only — Ollama (offline)",
    custom: "OpenAI-compatible endpoint",
  };
}
