// The settings tab's opening group: callouts, the advanced-settings reveal,
// and the desktop-integrations entry point, above the first heading.

import { Platform, type SettingGroupItem } from "obsidian";
import type { CliSignInProvider } from "../cli/backends/types";
import { cliNotReadyText } from "../cli/notReady";
import type ClaudeCompanionPlugin from "../main";
import { chatBackendForRuntime } from "../providers/runtimeBackend";
import { needsCredentialSetup } from "../providers/setupState";
import { hostForChatBackend } from "../integrations/hosts";

export interface IntroItemsContext {
  plugin: Pick<ClaudeCompanionPlugin, "desktopIntegrations" | "onboarding" | "refreshViews" | "router" | "settings">;
  secretStorageWorking(): boolean;
  storageBlurb(): string;
}

export function introItems(ctx: IntroItemsContext): SettingGroupItem[] {
  const { plugin } = ctx;
  return [
    {
      name: "Credentials are stored in this vault",
      // A credential the backend refused stays in this vault's data.json, which rides vault sync.
      visible: () => !ctx.secretStorageWorking(),
      render: (setting) => {
        const warn = setting.settingEl.createDiv({ cls: "cc-connect-callout" });
        const p = warn.createEl("p");
        p.appendText(
          "Your device’s secret storage did not accept the write, so keys and tokens remain in this vault’s "
            + "data.json — if the vault syncs to iCloud, Dropbox, or git, they sync with it. "
            + "Companion keeps them there rather than losing them, and moves them across as soon as the store works.",
        );
        if (Platform.isLinux) {
          p.appendText(" On Linux that needs kwallet, kwallet5, kwallet6, or gnome-libsecret installed.");
        }
      },
    },
    {
      name: "Step 1 — connect to Claude",
      // The one mandatory step, called out while it's missing.
      visible: () => {
        const router = plugin.router();
        return needsCredentialSetup({
          backend: router.chatBackend,
          hasAnthropicCredential: router.anthropic.hasCredentials(),
          hasClaudeCli: router.claudeCli.hasCredentials(),
          hasCodexCli: router.codexCli.hasCredentials(),
          hasOpencodeCli: router.opencodeCli.hasCredentials(),
          hasAgyCli: router.agyCli?.hasCredentials() ?? false,
          hasAcpCli: router.acpCli?.hasCredentials() ?? false,
        });
      },
      render: (setting) => {
        const callout = setting.settingEl.createDiv({ cls: "cc-connect-callout" });
        const p = callout.createEl("p");
        const backend = chatBackendForRuntime(plugin.settings.chatBackend, Platform.isMobile);
        const cli = hostForChatBackend(backend)?.chat;
        if (cli) {
          const cliProvider = (): CliSignInProvider | undefined => {
            const r = plugin.router();
            return backend === "claude-cli" ? r.claudeCli : backend === "codex-cli" ? r.codexCli : backend === "opencode-cli" ? r.opencodeCli : backend === "acp-cli" ? r.acpCli : r.agyCli;
          };
          p.appendText(`${cliNotReadyText(backend === "acp-cli" ? plugin.router().acpCli.backend : cli, cliProvider()?.probe?.())} You can also add an Anthropic API key below. `);
          setting.addButton((btn) =>
            btn.setButtonText("Re-check").onClick(async () => {
              await cliProvider()?.refresh?.();
              plugin.refreshViews?.();
            }),
          );
        } else {
          p.appendText("Add an Anthropic API key below to start chatting. Create one at ");
          p.createEl("a", { text: "console.anthropic.com", href: "https://console.anthropic.com/settings/keys" });
        }
        p.appendText(` — ${ctx.storageBlurb().replace(/^S/, "s")}`);
        setting.addButton((btn) =>
          btn.setButtonText("Guided setup…").setCta().onClick(() => plugin.onboarding?.().openSetupWizard?.()),
        );
      },
    },
    {
      name: "Desktop integrations",
      visible: () => !Platform.isMobile,
      desc: "Install the CAVI marketplace plugin and merge the Claude Desktop config.",
      aliases: ["marketplace", "claude desktop", "obsidian-agent"],
      render: (setting) => {
        setting.addButton((btn) => btn.setButtonText("Set up").onClick(() => plugin.desktopIntegrations().open()));
      },
    },
  ];
}
