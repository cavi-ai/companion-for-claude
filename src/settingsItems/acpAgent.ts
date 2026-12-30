// The row that sets, checks and reports the command of the Agent Client Protocol agent.

import { Platform, type SettingGroupItem, type TextComponent } from "obsidian";
import { cliNotReadyText, cliReadyText } from "../cli/notReady";
import { acpHosts } from "../integrations/hosts";
import { setAcpCommand } from "./actions";
import type { ConnectionItemsContext } from "./connection";

export function acpCommandItem(ctx: ConnectionItemsContext): SettingGroupItem {
  const { plugin } = ctx;
  return {
    name: "ACP agent command",
    aliases: ["agent client protocol", ...acpHosts().map((host) => host.label.toLowerCase())],
    desc: "The command is saved on this device. In chat, the agent runs in your vault folder with its own tools, settings and sign-in. Companion asks about each action the agent requests permission for.",
    visible: () => !Platform.isMobile && (plugin.settings.chatBackend === "acp-cli" || plugin.settings.settingsShowAdvanced),
    render: (setting) => {
      const status = setting.settingEl.querySelector<HTMLElement>(".cc-conn-status")
        ?? setting.settingEl.createDiv({ cls: "cc-setting-detail cc-conn-status", attr: { role: "status" } });
      const agent = plugin.router().acpCli;
      const probe = agent?.probe() ?? null;
      if (probe) ctx.renderStatus(status, { ok: probe.loggedIn, detail: probe.loggedIn ? cliReadyText(agent.backend, probe) : cliNotReadyText(agent.backend, probe) });
      let draft = plugin.settings.acpCommand;
      let input: TextComponent;
      const check = async (): Promise<void> => {
        setAcpCommand(plugin.settings, draft);
        await plugin.saveSettings();
        ctx.renderStatus(status, { ok: true, detail: "Checking…" });
        ctx.renderStatus(status, await plugin.router().acpCli.test());
        plugin.refreshViews();
      };
      setting.addText((text) => {
        input = text;
        text.inputEl.addClass("cc-input-width-fluid-320");
        text.inputEl.setAttribute("aria-label", "ACP agent command");
        text.setPlaceholder("agent --acp").setValue(draft).onChange((value) => { draft = value; });
        text.inputEl.addEventListener("keydown", (event) => {
          if (event.key === "Enter" && !event.isComposing) { event.preventDefault(); void check(); }
        });
      });
      for (const host of acpHosts()) {
        setting.addButton((button) => button.setButtonText(host.label).setTooltip(`Fill in ${host.acpCommand}`).onClick(() => {
          draft = host.acpCommand;
          input.setValue(draft);
        }));
      }
      setting.addButton((button) => button.setButtonText("Save & check").setCta().onClick(check));
    },
  };
}
