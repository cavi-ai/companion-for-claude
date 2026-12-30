// The Claude utility model and batch runs rows of the Local models page.

import type { DropdownComponent, SettingGroupItem } from "obsidian";
import type ClaudeCompanionPlugin from "../main";
import { distinctModels } from "../providers/localModels";

export type UtilityModelPlugin = Pick<ClaudeCompanionPlugin, "modelCatalogs" | "onSettingsChanged" | "saveSettings" | "settings">;

export function utilityModelItems(plugin: UtilityModelPlugin): SettingGroupItem[] {
  return [
    {
      name: "Claude utility model",
      desc: "Answers summaries, tagging, and source enrichment when they run on Claude.",
      render: (setting) => {
        let dropdown: DropdownComponent;
        let disposed = false;
        const catalog = () => plugin.modelCatalogs().claude;
        const status = setting.descEl.createDiv({ cls: "cc-cli-model-status" });
        const fill = (): void => {
          const id = plugin.settings.utilityModel;
          dropdown.selectEl.empty();
          dropdown.addOption("", "Same as chat model");
          for (const model of distinctModels([...catalog().models(true), { id, label: catalog().label(id) ?? id }])) dropdown.addOption(model.id, model.label);
          dropdown.setValue(id);
          status.setText(catalog().unavailable() ? "The model list could not be loaded." : "");
        };
        setting.addDropdown((component) => {
          dropdown = component;
          fill();
          dropdown.onChange(async (value) => {
            plugin.settings.utilityModel = value;
            await plugin.saveSettings();
          });
        });
        const refresh = (): void => {
          void catalog().refresh(true).then(() => { if (!disposed) fill(); });
        };
        const unsubscribe = plugin.onSettingsChanged(() => {
          fill();
          refresh();
        });
        refresh();
        return () => { disposed = true; unsubscribe(); };
      },
    },
    {
      name: "Batch runs",
      desc: "Enrich all and folder tidying send their notes as one batch when the utility provider offers batches. Results arrive later, usually within an hour and at most a day, at a lower price. The provider stores the submitted note text until Companion deletes the batch, once every result is handled or you discard it, or for up to 29 days if it is not deleted.",
      control: { type: "toggle", key: "utilityBatchRuns" },
    },
  ];
}
