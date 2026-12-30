import { Platform } from "obsidian";
import { CHOOSE_MODEL, selectedModelValue, type ModelChoiceGroup } from "./modelCatalog";
import type { ComposerHost } from "./hosts";

/** Header and composer selections stay aligned without rebuilding the focused dropdown. */
export function syncModelSelection(controls: HTMLElement, settings: ComposerHost["settings"], claudeModel: string): void {
  const select = controls.querySelector<HTMLSelectElement>(".cc-ctl-model select")
    ?? controls.querySelector<HTMLElement>(".cc-ctl-model")?.querySelector<HTMLSelectElement>("select");
  if (!select) return;
  select.value = selectedModelValue(settings, claudeModel, Platform.isMobile);
}

/** Retain the native select, groups and options as discovery extends the shared catalog. */
export function reconcileModelOptions(select: HTMLSelectElement, groups: ModelChoiceGroup[], selected: string): void {
  const oldGroups = new Map([...select.querySelectorAll<HTMLOptGroupElement>("optgroup")].map(group => [group.getAttribute("data-backend"), group]));
  for (const group of groups) {
    const element = oldGroups.get(group.backend) ?? select.createEl("optgroup", { attr: { label: group.label, "data-backend": group.backend } });
    oldGroups.delete(group.backend);
    element.setAttr("label", group.label);
    const oldOptions = new Map([...element.querySelectorAll<HTMLOptionElement>("option")].map(option => [option.getAttribute("value"), option]));
    for (const choice of group.choices) {
      const option = oldOptions.get(choice.value) ?? element.createEl("option", { attr: { value: choice.value } });
      oldOptions.delete(choice.value);
      option.setText(choice.label);
    }
    for (const stale of oldOptions.values()) stale.remove();
  }
  for (const stale of oldGroups.values()) stale.remove();
  const listed = groups.some(group => group.choices.some(choice => choice.value === selected));
  let prompt = select.querySelector<HTMLOptionElement>(".cc-choose-model");
  if (listed) prompt?.remove();
  else {
    prompt ??= select.createEl("option", { cls: "cc-choose-model" });
    prompt.setText(`${CHOOSE_MODEL}…`);
    prompt.setAttr("value", selected);
    prompt.disabled = true;
  }
  select.value = selected;
}
