// The Connection group: authentication, credentials, model, chat backend, the
// on-device model download, and the CLI backends' status rows.

import { Platform, type SettingGroupItem } from "obsidian";
import { CompanionNotice as Notice } from "../notice";
import type ClaudeCompanionPlugin from "../main";
import { chatBackendOptions } from "../providers/runtimeBackend";
import { clearDeviceModel, deviceModelCached } from "../device/models";
import { MODELS_DEV_URL } from "../models/modelsDev";
import type { ProviderStatus } from "../providers/types";
import { readAnthropicEnv, hasAnthropicEnvCredential } from "../providers/env";
import { acpBackend } from "../cli/backends/acp";
import { agyBackend } from "../cli/backends/agy";
import { claudeBackend } from "../cli/backends/claude";
import { codexBackend } from "../cli/backends/codex";
import { opencodeBackend } from "../cli/backends/opencode";
import type { CliBackend } from "../cli/backends/types";
import { cliNotReadyText, cliReadyText } from "../cli/notReady";
import type { CliProvider } from "../providers/cliProvider";
import { acpCommandItem } from "./acpAgent";
import { canDeleteDeviceModel, setCredential } from "./actions";
import { claudeModelItem, cliModelItem } from "./cliModels";

export interface ConnectionItemsContext {
  plugin: Pick<ClaudeCompanionPlugin, "connection" | "deviceChat" | "modelCatalogs" | "onboarding" | "onSettingsChanged" | "refreshViews" | "router" | "saveSettings" | "settings">;
  storageBlurb(): string;
  renderStatus(el: HTMLElement, status: ProviderStatus): void;
}

/** Status row + "Check <label>" button for one CLI backend, shared by Claude Code, Codex, and OpenCode. */
function cliStatusItems(ctx: ConnectionItemsContext, backend: CliBackend, cliOf: (router: ReturnType<ClaudeCompanionPlugin["router"]>) => CliProvider): SettingGroupItem[] {
  const { plugin } = ctx;
  return [
    {
      name: backend.label,
      desc: `Status of the ${backend.binary} command this backend runs. Companion never sees your credentials; ${backend.label} holds them.`,
      render: (setting) => {
        const status = setting.settingEl.querySelector<HTMLElement>(".cc-conn-status")
          ?? setting.settingEl.createDiv({ cls: "cc-setting-detail cc-conn-status", attr: { role: "status" } });
        const cli = cliOf(plugin.router()) as CliProvider | undefined;
        const probe = cli?.probe?.() ?? null;
        if (probe) ctx.renderStatus(status, { ok: probe.loggedIn, detail: probe.loggedIn ? cliReadyText(backend, probe) : cliNotReadyText(backend, probe) });
        setting.addButton((btn) =>
          btn
            .setButtonText(`Check ${backend.label}`)
            .onClick(async () => {
              ctx.renderStatus(status, { ok: true, detail: "Checking…" });
              const target = cliOf(plugin.router()) as CliProvider | undefined;
              const result = target ? await target.test() : { ok: false, detail: `${backend.label} unavailable.` };
              ctx.renderStatus(status, result);
              plugin.refreshViews();
            }),
        );
      },
    },
  ];
}

function deviceModelDownloadItem(ctx: ConnectionItemsContext): SettingGroupItem {
  const { plugin } = ctx;
  return {
    name: "On-device model download",
    desc: "One explicit download from Hugging Face and the ONNX runtime CDN, cached on this device. Missing files require another explicit download. On-device chat text stays in Obsidian; utility task routing is separate. Loading pauses mobile embeddings to reduce memory use. No model loads when Obsidian starts.",
    visible: () => plugin.settings.chatBackend === "device",
    render: (setting) => {
      const status = setting.descEl.createDiv();
      const storage = typeof caches === "undefined" ? undefined : caches;
      const id = plugin.settings.deviceChatModel;
      void deviceModelCached(id, storage).then((ready) => status.setText(ready ? "Downloaded on this device." : "Model not downloaded on this device."));
      let abort: AbortController | undefined;
      setting.addButton((button) => button.setButtonText("Download model").setCta().onClick(async () => {
        if (abort) return;
        abort = new AbortController();
        button.setDisabled(true);
        status.setText("Checking GPU support inside Obsidian…");
        try {
          const support = await plugin.router().device.test();
          if (abort.signal.aborted) return;
          if (!support.ok) throw new Error(support.detail);
          status.setText("Downloading and preparing model…");
          await plugin.deviceChat().download(id, (percent) => status.setText(`Downloading model · ${percent}%`), abort.signal);
          status.setText("Downloaded. Open Companion chat to use this model.");
        } catch (error) { status.setText(error instanceof Error ? error.message : String(error)); }
        finally { abort = undefined; button.setDisabled(false); }
      }));
      setting.addButton((button) => button.setButtonText("Stop").onClick(() => { abort?.abort(); plugin.deviceChat().cancel(); status.setText("On-device request stopped."); }));
      setting.addButton((button) => button.setButtonText("Delete model").onClick(async () => {
        if (!canDeleteDeviceModel({ chatBusy: plugin.deviceChat().busy(), downloading: abort !== undefined })) { new Notice("Stop the on-device request before deleting its model."); return; }
        try { await clearDeviceModel(id, storage); status.setText("Model removed from this device."); }
        catch (error) { status.setText(error instanceof Error ? error.message : String(error)); }
      }));
    },
  };
}

export function connectionItems(ctx: ConnectionItemsContext): SettingGroupItem[] {
  const { plugin } = ctx;
  const s = plugin.settings;
  return [
    {
      name: "Authentication",
      desc: "How Companion for Claude authenticates to Anthropic. API key is the standard, store-safe option.",
      control: {
        type: "dropdown",
        key: "authMode",
        options: {
          apiKey: "API key (recommended)",
          oauthToken: "Long-term OAuth token (subscription)",
          environment: "Import from environment",
        },
      },
    },
    {
      name: "Anthropic API key",
      aliases: ["credential", "anthropic", "sk-ant"],
      visible: () => plugin.settings.authMode === "apiKey",
      render: (setting) => {
        setting.setDesc(
          createFragment((frag) => {
            frag.appendText("Bring your own key from ");
            frag.createEl("a", { text: "console.anthropic.com", href: "https://console.anthropic.com/settings/keys" });
            frag.appendText(`. ${ctx.storageBlurb()}`);
          }),
        );
        let draft = s.apiKey;
        const status = setting.settingEl.querySelector<HTMLElement>(".cc-conn-status")
          ?? setting.settingEl.createDiv({ cls: "cc-setting-detail cc-conn-status", attr: { role: "status" } });
        let pending = false;
        let button!: import("obsidian").ButtonComponent;
        const connect = async (): Promise<void> => {
          if (pending) return;
          pending = true;
          button.setDisabled(true);
          status.setText("Connecting…");
          try { ctx.renderStatus(status, await plugin.connection().connect({ backend: "claude", apiKey: draft })); }
          finally { pending = false; button.setDisabled(false); }
        };
        setting.addText((text) => {
          text.inputEl.type = "password";
          text.inputEl.setAttribute("aria-label", "Anthropic API key");
          text.setPlaceholder("sk-ant-api…").setValue(draft).onChange((value) => { draft = value; });
          text.inputEl.addEventListener("keydown", (event) => {
            if (event.key === "Enter" && !event.isComposing) { event.preventDefault(); draft = text.getValue(); void connect(); }
          });
        });
        setting.addButton((btn) => { button = btn; btn.setButtonText("Connect").setCta().onClick(connect); });

      },
    },
    {
      name: "OAuth token",
      aliases: ["subscription", "setup-token", "sk-ant-oat"],
      visible: () => plugin.settings.authMode === "oauthToken",
      render: (setting) => {
        setting.setDesc(
          "Paste a long-term token from `claude setup-token` (starts with sk-ant-oat). Requests authenticate as your Claude subscription, "
            + `so usage draws on your plan's limits rather than pay-as-you-go API credit. ${ctx.storageBlurb()} Sent as a bearer token.`,
        );
        setting.addText((text) => {
          text.inputEl.type = "password";
          text.inputEl.addClass("cc-input-width-320");
          text
            .setPlaceholder("sk-ant-oat…")
            .setValue(s.oauthToken)
            .onChange(async (v) => {
              setCredential(s, "oauthToken", v);
              await plugin.saveSettings();
            });
        });
      },
    },
    {
      name: "Environment credential",
      aliases: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL"],
      visible: () => plugin.settings.authMode === "environment",
      render: (setting) => {
        const env = readAnthropicEnv();
        const found = hasAnthropicEnvCredential(env);
        const detail = found
          ? `Using ${env.ANTHROPIC_API_KEY ? "ANTHROPIC_API_KEY" : "ANTHROPIC_AUTH_TOKEN"}` + (env.ANTHROPIC_BASE_URL ? " + ANTHROPIC_BASE_URL" : "") + " from the environment."
          : "No ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN found in this process's environment. Note: apps launched from the macOS Dock often don't inherit shell exports — launch Obsidian from a terminal, or use one of the other modes.";
        const box = setting.settingEl.querySelector<HTMLElement>(".cc-conn-status")
          ?? setting.settingEl.createDiv({ cls: "cc-setting-detail cc-conn-status", attr: { role: "status" } });
        box.toggleClass("is-ok", found);
        box.toggleClass("is-err", !found);
        box.setText((found ? "✓ " : "✗ ") + detail);
      },
    },
    {
      name: "API base URL",
      desc: "Optional. Point at a gateway/proxy instead of api.anthropic.com. Leave blank for the default.",
      control: { type: "text", key: "baseUrl", placeholder: "https://api.anthropic.com" },
    },
    {
      name: "Save & test connection",
      visible: () => plugin.settings.authMode !== "apiKey",
      desc: "Saves settings and sends a tiny request to verify your credential.",
      render: (setting) => {
        const status = setting.settingEl.querySelector<HTMLElement>(".cc-conn-status")
          ?? setting.settingEl.createDiv({ cls: "cc-setting-detail cc-conn-status", attr: { role: "status" } });
        setting.addButton((btn) =>
          btn
            .setButtonText("Save & test")
            .setCta()
            .onClick(async () => {
              ctx.renderStatus(status, { ok: true, detail: "Testing…" });
              const result = await plugin.connection().connect({ backend: "claude" });
              ctx.renderStatus(status, result);
            }),
        );
      },
    },
    claudeModelItem(ctx),
    {
      name: "Custom model id",
      desc: "Optional. Overrides the dropdown — useful for a gateway name or a model the list leaves out.",
      visible: () => Platform.isMobile || plugin.settings.chatBackend !== "claude-cli",
      control: { type: "text", key: "customModel", placeholder: "Model id" },
    },
    {
      name: "Custom model id",
      desc: "Enter a Claude Code model selector.",
      visible: () => !Platform.isMobile && plugin.settings.chatBackend === "claude-cli",
      control: { type: "text", key: "claudeCodeModel", placeholder: "Model id" },
    },
    {
      name: "Price catalog URL",
      desc: "Prices behind the session cost shown for API keys. Companion requests this catalog only when a cost is about to be shown, once a day or again after ten minutes when a lookup brought no prices, and keeps your provider's prices on this device. The request carries no credential and no chat or vault data. A model it does not list shows token totals only. Leave blank to turn price lookups off.",
      control: { type: "text", key: "priceCatalogUrl", placeholder: MODELS_DEV_URL },
    },
    {
      name: "Chat backend",
      desc: "On-device GPU runs text chat inside Obsidian with a downloaded model. It requires WebGPU and float16 support in this app. Auto starts with Claude and can fall back to a reachable endpoint. CLI backends run on desktop.",
      control: {
        type: "dropdown",
        key: "chatBackend",
        options: chatBackendOptions(Platform.isMobile),
      },
    },
    {
      name: "On-device model",
      desc: "SmolLM2 is the smaller default; Qwen3 is a larger alternative for broader chat tasks. Download sizes exclude runtime files and are smaller than peak memory use. Text only; agent tools are unavailable. Context is limited to 2048 input tokens and replies to 256 tokens.",
      visible: () => plugin.settings.chatBackend === "device",
      control: { type: "dropdown", key: "deviceChatModel", options: Object.fromEntries(plugin.modelCatalogs().device.setupChoices().map((m) => [m.id, m.label])) },
    },
    deviceModelDownloadItem(ctx),
    ...(Platform.isMobile ? [] : cliStatusItems(ctx, claudeBackend, (r) => r.claudeCli)),
    ...(Platform.isMobile ? [] : cliStatusItems(ctx, codexBackend, (r) => r.codexCli)),
    cliModelItem(ctx, codexBackend, "codexModel"),
    ...(Platform.isMobile ? [] : cliStatusItems(ctx, opencodeBackend, (r) => r.opencodeCli)),
    cliModelItem(ctx, opencodeBackend, "opencodeModel"),
    ...(Platform.isMobile ? [] : cliStatusItems(ctx, agyBackend, (r) => r.agyCli)),
    cliModelItem(ctx, agyBackend, "agyModel"),
    acpCommandItem(ctx),
    cliModelItem(ctx, acpBackend, "acpModel"),
    {
      name: "Max response tokens",
      desc: "Upper bound on a single reply (cap 64000). Higher values leave less context-window room.",
      control: { type: "number", key: "maxTokens", min: 1, max: 64000, step: 1 },
    },
  ];
}
