// The Local models page of the settings tab: Ollama and OpenAI-compatible
// endpoint hosts, model pickers with Detect, connection tests, and the tag
// classifier backend.

import type { ButtonComponent, DropdownComponent, SettingGroupItem, TextComponent } from "obsidian";
import { CompanionNotice as Notice } from "../notice";
import type ClaudeCompanionPlugin from "../main";
import { mergeDetectedModels, ollamaHostKey, ollamaKey, supportsOllamaChat } from "../providers/localModels";
import type { ProviderStatus } from "../providers/types";
import { CHOOSE_MODEL } from "../view/chat/modelCatalog";
import { utilityModelItems } from "./utilityModel";

/** Models found by the last Detect, kept by the settings tab across re-renders. */
export interface DetectedModels {
  ollama: { host: string; models: ReadonlyMap<string, readonly string[]> } | null;
  endpoint: string[] | null;
  endpointCurrent?: () => boolean;
}

export interface LocalModelsItemsContext {
  plugin: Pick<ClaudeCompanionPlugin, "modelCatalogs" | "onSettingsChanged" | "refreshViews" | "router" | "saveSettings" | "settings">;
  detected: DetectedModels;
  /** Re-render the settings page. */
  update(): void;
  renderStatus(el: HTMLElement, status: ProviderStatus): void;
}

export function localModelsItems(ctx: LocalModelsItemsContext): SettingGroupItem[] {
  const { plugin, detected } = ctx;
  return [
    {
      name: "Utility tasks backend",
      desc: "Summaries, auto-tagging, and ingestion go to this backend instead of Claude. Claude Code sign-in covers chat only. Background tasks (tagging, source enrichment, memory) need an API key or a local model.",
      control: { type: "dropdown", key: "utilityBackend", options: { claude: "Claude", ollama: "Ollama (local)", custom: "OpenAI-compatible endpoint" } },
    },
    ...utilityModelItems(plugin),
    { name: "Ollama host", desc: "Base URL of your local Ollama server.", control: { type: "text", key: "ollamaHost", placeholder: "http://localhost:11434" } },
    {
      name: "Local chat model",
      desc: "Click Detect to list the models your Ollama server has pulled, then choose one. Until then, you can type a model id.",
      render: (setting) => {
        const currentHost = (): string => ollamaHostKey(plugin.settings.ollamaHost);
        let host = currentHost();
        let request = 0;
        let text: TextComponent;
        let dropdown: DropdownComponent;
        let button: ButtonComponent;
        const capsEl = setting.settingEl.createDiv({ cls: "cc-model-caps setting-item-description" });
        const fill = (): void => {
          const models = detected.ollama?.host === host ? detected.ollama.models : undefined;
          const current = plugin.settings.ollamaModel;
          const chat = [...(models ?? [])].filter(([, caps]) => supportsOllamaChat(caps)).map(([id]) => id);
          if (chat.length) {
            text.inputEl.remove();
            dropdown.selectEl.empty();
            if (!current.trim()) dropdown.addOption("", `${CHOOSE_MODEL}…`);
            for (const id of mergeDetectedModels(chat, current, ollamaKey)) dropdown.addOption(id, id);
            dropdown.setValue(current.trim());
            setting.controlEl.insertBefore(dropdown.selectEl, button.buttonEl);
          } else {
            dropdown.selectEl.remove();
            text.setValue(current);
            setting.controlEl.insertBefore(text.inputEl, button.buttonEl);
          }
          capsEl.empty();
          for (const [id, caps] of models ?? []) {
            if (!caps.includes("completion")) continue;
            const tools = caps.includes("tools");
            const thinking = caps.includes("thinking");
            const row = capsEl.createDiv({ cls: "cc-model-caps-row" });
            row.createSpan({ text: id, cls: "cc-model-caps-name" });
            row.createSpan({ text: `tools ${tools ? "✓" : "✗"}`, cls: tools ? "is-ok" : "is-err" });
            row.createSpan({ text: `thinking ${thinking ? "✓" : "✗"}`, cls: thinking ? "is-ok" : "" });
            if (!tools) row.createSpan({ text: " — chat only, no agent", cls: "setting-item-description" });
          }
        };
        const syncHost = (): void => {
          const next = currentHost();
          if (next === host) return;
          host = next;
          request++;
          button.setButtonText("Detect").setDisabled(false);
          fill();
        };
        setting.addText((component) => {
          text = component.onChange(async (value) => {
            plugin.settings.ollamaModel = value.trim();
            await plugin.saveSettings();
          });
        });
        setting.addDropdown((component) => {
          dropdown = component.onChange(async (value) => {
            if (currentHost() !== host) return;
            plugin.settings.ollamaModel = value;
            await plugin.saveSettings();
          });
        });
        setting.addButton((component) => {
          button = component
            .setButtonText("Detect")
            .setTooltip("Query the Ollama server for installed models")
            .onClick(async () => {
              syncHost();
              const attempt = ++request;
              const isCurrent = (): boolean => attempt === request && currentHost() === host;
              button.setButtonText("Detecting…").setDisabled(true);
              try {
                await plugin.saveSettings();
                if (!isCurrent()) return;
                const ollama = plugin.router().ollama;
                const catalog = plugin.modelCatalogs().local;
                await catalog.refresh();
                if (!isCurrent()) return;
                const found = catalog.unavailable() ? [] : catalog.models().map(({ id }) => id);
                const models = new Map(await Promise.all(found.map(async (id) => [id, await ollama.capabilities(id)] as const)));
                if (!isCurrent()) return;
                detected.ollama = { host, models };
                fill();
                new Notice(found.length
                  ? `Detected ${found.length} model(s).`
                  : "No Ollama models detected. Is `ollama serve` running, and have you pulled a model?");
              } finally {
                if (attempt === request) button.setButtonText("Detect").setDisabled(false);
              }
            });
        });
        fill();
        const unsubscribe = plugin.onSettingsChanged(syncHost);
        return () => { request++; unsubscribe(); };
      },
    },
    {
      name: "Test local connection",
      desc: "Checks that Ollama is reachable and lists pulled models.",
      render: (setting) => {
        const status = setting.settingEl.createDiv({ cls: "cc-conn-status" });
        setting.addButton((btn) =>
          btn.setButtonText("Test Ollama").onClick(async () => {
            await plugin.saveSettings();
            ctx.renderStatus(status, { ok: true, detail: "Testing…" });
            ctx.renderStatus(status, await plugin.router().ollama.test());
          }),
        );
      },
    },
    { name: "Utility model (optional)", desc: "A smaller model for utility tasks (tagging, summaries, ingestion). Empty = use the chat model above. A 1–3B model is plenty and much faster.", control: { type: "text", key: "ollamaUtilityModel" } },
    {
      name: "Tag classifier backend",
      desc: "Which model judges uncertain tag merges in Optimize brain. Tag names and note titles go to it. Ollama and endpoint choices never fall back to Claude.",
      control: { type: "dropdown", key: "classifierBackend", options: { utility: "Same as utility tasks", ollama: "Ollama (local)", custom: "OpenAI-compatible endpoint" } },
    },
    { name: "Tag classifier model (optional)", desc: "Model id for the classifier. Empty = the backend's configured model. Ignored when the backend is the same as utility tasks.", control: { type: "text", key: "classifierModel" } },
    { name: "Endpoint host", desc: "Base URL, with or without /v1 (e.g. http://localhost:1234).", control: { type: "text", key: "openaiCompatHost", placeholder: "http://localhost:1234" } },
    {
      name: "Endpoint model",
      desc: "Choose a model the server exposes, or type its id. Click Detect to refresh the list.",
      render: (setting) => {
        const identity = () => {
          const { openaiCompatHost: host, openaiCompatKey: key } = plugin.settings;
          return () => plugin.settings.openaiCompatHost === host && plugin.settings.openaiCompatKey === key;
        };
        if (!detected.endpointCurrent?.()) detected.endpoint = null;
        const models = detected.endpoint;
        let current = identity();
        let request = 0;
        let button: ButtonComponent;
        if (models && models.length > 0) {
          setting.addDropdown((dd) => {
            const merged = mergeDetectedModels(models, plugin.settings.openaiCompatModel);
            const chosen = plugin.settings.openaiCompatModel.trim();
            if (!chosen) dd.addOption("", `${CHOOSE_MODEL}…`);
            for (const m of merged) dd.addOption(m, m);
            dd.setValue(chosen).onChange(async (v) => {
              if (!detected.endpointCurrent?.()) return;
              plugin.settings.openaiCompatModel = v;
              await plugin.saveSettings();
              plugin.refreshViews();
            });
          });
        } else {
          setting.addText((text) =>
            text.setValue(plugin.settings.openaiCompatModel).onChange(async (v) => {
              plugin.settings.openaiCompatModel = v.trim();
              await plugin.saveSettings();
              plugin.refreshViews();
            }),
          );
        }
        setting.addButton((btn) => {
          button = btn
            .setButtonText("Detect")
            .setTooltip("Query the endpoint for the models it serves")
            .onClick(async () => {
              const attempt = ++request;
              const valid = () => attempt === request && current();
              btn.setButtonText("Detecting…").setDisabled(true);
              try {
                await plugin.saveSettings();
                if (!valid()) return;
                const catalog = plugin.modelCatalogs().custom;
                await catalog.refresh();
                if (!valid()) return;
                const found = catalog.unavailable() ? [] : catalog.models().map(({ id }) => id);
                detected.endpoint = found;
                detected.endpointCurrent = current;
                new Notice(found.length ? `Detected ${found.length} model(s).` :
                  "No models detected. Check the endpoint host, and that the server has a model loaded.");
                plugin.refreshViews();
                ctx.update();
              } finally {
                if (attempt === request) btn.setButtonText("Detect").setDisabled(false);
              }
            });
        });
        const unsubscribe = plugin.onSettingsChanged(() => {
          if (current()) return;
          current = identity();
          request++;
          button.setButtonText("Detect").setDisabled(false);
          detected.endpoint = null;
          delete detected.endpointCurrent;
          if (models?.length) ctx.update();
        });
        return () => { request++; unsubscribe(); };
      },
    },
    {
      name: "Endpoint API key",
      desc: "Optional. Most local servers accept anything or nothing.",
      render: (setting) => {
        setting.addText((text) => {
          text.inputEl.type = "password";
          text.setValue(plugin.settings.openaiCompatKey).onChange(async (v) => {
            plugin.settings.openaiCompatKey = v.trim();
            await plugin.saveSettings();
          });
        });
      },
    },
    {
      name: "Test endpoint",
      desc: "Checks the endpoint is reachable and lists its models.",
      render: (setting) => {
        const status = setting.settingEl.createDiv({ cls: "cc-conn-status" });
        setting.addButton((btn) =>
          btn.setButtonText("Test endpoint").onClick(async () => {
            await plugin.saveSettings();
            ctx.renderStatus(status, { ok: true, detail: "Testing…" });
            ctx.renderStatus(status, await plugin.router().openaiCompat.test());
          }),
        );
      },
    },
  ];
}
