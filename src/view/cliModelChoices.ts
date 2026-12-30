import type { CliModel } from "../cli/modelDiscovery";
import { distinctModels } from "../providers/localModels";

export function cliModelChoices(models: CliModel[], configured: string, label: string): CliModel[] {
  const choices = distinctModels(models);
  const current = configured.trim();
  if (current && !choices.some(m => m.id === current)) choices.push({ id: current, label: `${current} (current)` });
  return [{ id: "", label: `${label} default` }, ...choices];
}
