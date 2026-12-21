// Shared per-user application data directory for Companion's local bridge and CLI.
// Pure: no Obsidian or Node imports.

import type { DesktopPlatform } from "./desktop";

/** Folder name under each platform's per-user application data directory. */
export const COMPANION_APP_DIR = "Companion for Claude";

/** Per-user Companion application data directory (includes Linux XDG support). */
export function companionDataDir(
  platform: DesktopPlatform,
  homeDir: string,
  env: Record<string, string | undefined> = {},
): string {
  if (platform === "win32") {
    const appData = env.APPDATA?.replace(/[\\/]+$/, "") || `${homeDir}\\AppData\\Roaming`;
    return `${appData}\\${COMPANION_APP_DIR}`;
  }
  if (platform === "linux") {
    const configHome = (env.XDG_CONFIG_HOME?.trim() || `${homeDir.replace(/\/+$/, "")}/.config`).replace(/\/+$/, "");
    return `${configHome}/${COMPANION_APP_DIR}`;
  }
  return `${homeDir.replace(/\/+$/, "")}/Library/Application Support/${COMPANION_APP_DIR}`;
}
