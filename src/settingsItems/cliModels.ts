import { Platform, type DropdownComponent, type SettingGroupItem, type TextComponent } from "obsidian";
import { distinctModels } from "../providers/localModels";
import { chatBackendForRuntime } from "../providers/runtimeBackend";
import type { CliBackend } from "../cli/backends/types";
import type { CliModel } from "../cli/modelDiscovery";
import { activeClaudeCatalog, CHOOSE_MODEL } from "../view/chat/modelCatalog";
import { cliModelChoices } from "../view/cliModelChoices";
import type { ConnectionItemsContext } from "./connection";

const CUSTOM = "__companion_custom_model__";

/** The Claude model dropdown: the models the active chat connection reports, plus the chosen one. */
export function claudeModelItem(ctx: ConnectionItemsContext): SettingGroupItem {
  const { plugin } = ctx;
  return {
    name: "Model",
    desc: "Choose a model reported by your chat connection.",
    render: (setting) => {
      const catalog = () => activeClaudeCatalog(plugin.modelCatalogs(), plugin.settings.chatBackend, Platform.isMobile);
      const isCode = () => chatBackendForRuntime(plugin.settings.chatBackend, Platform.isMobile) === "claude-cli";
      let dropdown: DropdownComponent;
      let disposed = false;
      const status = setting.descEl.createDiv({ cls: "cc-cli-model-status" });
      const fill = (): void => {
        const id = isCode() ? plugin.settings.claudeCodeModel : plugin.settings.model;
        dropdown.selectEl.empty();
        if (!id) dropdown.addOption("", !isCode() && plugin.settings.customModel.trim() ? "Custom model id" : `${CHOOSE_MODEL}…`);
        for (const model of distinctModels([...catalog().models(), { id, label: catalog().label(id) ?? id }])) dropdown.addOption(model.id, model.label);
        dropdown.setValue(id);
        status.setText(catalog().unavailable() ? "The model list could not be loaded. A custom model id works without it." : "");
      };
      setting.addDropdown((component) => {
        dropdown = component;
        fill();
        dropdown.onChange(async (value) => {
          if (isCode()) plugin.settings.claudeCodeModel = value;
          else plugin.settings.model = value;
          await plugin.saveSettings();
        });
      });
      const refresh = (): void => {
        void catalog().refresh().then(() => { if (!disposed) fill(); });
      };
      const unsubscribe = plugin.onSettingsChanged(() => {
        fill();
        refresh();
      });
      refresh();
      return () => { disposed = true; unsubscribe(); };
    },
  };
}

export function cliModelItem(ctx: ConnectionItemsContext, backend: CliBackend, key: "codexModel" | "opencodeModel" | "agyModel" | "acpModel"): SettingGroupItem {
  const { plugin } = ctx;
  // An ACP agent accepts only the models it reports.
  const custom = key !== "acpModel";
  return {
    name: `${backend.label} model`,
    visible: () => !Platform.isMobile && (plugin.settings.chatBackend === backend.id || plugin.settings.settingsShowAdvanced),
    desc: custom ? `Choose a model detected by ${backend.label}, keep its default, or enter a custom model ID.` : "Choose a model the agent reports, or keep its default.",
    render: (setting) => {
      const r = plugin.router() as Partial<ReturnType<typeof plugin.router>>;
      const provider = key === "codexModel" ? r.codexCli : key === "agyModel" ? r.agyCli : key === "acpModel" ? r.acpCli : r.opencodeCli;
      let models: CliModel[] = [];
      let dropdown: DropdownComponent;
      let customId: TextComponent | undefined;
      const fill = (): void => {
        dropdown.selectEl.empty();
        for (const model of cliModelChoices(models, plugin.settings[key], backend.label)) dropdown.addOption(model.id, model.label);
        if (custom) dropdown.addOption(CUSTOM, "Custom model…");
        dropdown.setValue(plugin.settings[key]);
      };
      setting.addDropdown((component) => {
        dropdown = component;
        dropdown.selectEl.setAttr("aria-label", `${backend.label} model`);
        fill();
        dropdown.onChange(async (value) => {
          if (customId) {
            if (value === CUSTOM) { customId.inputEl.hidden = false; customId.inputEl.focus(); return; }
            customId.inputEl.hidden = true;
            customId.setValue(value);
          }
          plugin.settings[key] = value;
          await plugin.saveSettings();
          plugin.refreshViews();
        });
      });
      if (custom) setting.addText((component) => {
        customId = component;
        component.setPlaceholder("Custom model ID").setValue(plugin.settings[key]);
        component.inputEl.setAttr("aria-label", `Custom ${backend.label} model ID`);
        component.inputEl.hidden = true;
        component.onChange(async (value) => {
          plugin.settings[key] = value.trim();
          fill();
          await plugin.saveSettings();
          plugin.refreshViews();
        });
      });
      const status = setting.descEl.createDiv({ cls: "cc-cli-model-status" });
      setting.addButton((button) => {
        const load = async (refresh = false): Promise<void> => {
          button.setDisabled(true);
          status.setText("Detecting models…");
          try {
            models = provider ? await provider.listModels(refresh) : [];
            fill();
            status.setText(models.length ? `${models.length} models detected.` : custom ? "No models detected. Use the CLI default or a custom model ID." : "The agent reports no models and uses its own default.");
          } catch (error) {
            status.setText(`Couldn’t detect models: ${error instanceof Error ? error.message : String(error)}`);
          } finally { button.setDisabled(false); }
        };
        button.setButtonText("Refresh").onClick(() => load(true));
        void load();
      });
    },
  };
}
