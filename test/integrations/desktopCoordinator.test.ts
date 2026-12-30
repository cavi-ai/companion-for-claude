import { describe, expect, it } from "vitest";
import { DesktopIntegrationCoordinator, type DesktopIntegrationRuntime } from "../../src/integrations/desktopCoordinator";
import type { ClaudeCodeInspection } from "../../src/integrations/desktop";
import type { CliHostInspection } from "../../src/integrations/cliHosts";

const ready: ClaudeCodeInspection = {
  claude: { available: true, version: "2.1.226" },
  obsidian: { available: true, version: "1.12.7" },
  marketplaceInstalled: true,
  pluginInstalled: true,
  pluginEnabled: true,
  bridge: { enabled: false, registered: false },
};

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (cause: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};

const runtime = (overrides: Partial<DesktopIntegrationRuntime> = {}): DesktopIntegrationRuntime => ({
  inspectClaudeCode: async () => ready,
  setupClaudeCode: async () => ready,
  installClaudeDesktop: async () => ({ bundlePath: "/tmp/companion-obsidian-vault.mcpb", connectionPath: "/bridge.json", configPath: "/config.json" }),
  openTerminalAtVault: async () => ({ opened: true }),
  ...overrides,
});

describe("DesktopIntegrationCoordinator", () => {
  it("keeps Claude Code readiness when another host's installer is canceled", async () => {
    const coordinator = new DesktopIntegrationCoordinator({
      runtime: runtime({
        previewAgentInstall: async () => ({ host: "codex", release: { tag: "v1", commit: "c".repeat(40) }, destination: "/plugins", files: [], hash: "hash" }),
        applyAgentInstall: async () => { throw new Error("Installation was canceled"); },
      }),
      providerReady: () => true,
      vaultPath: "/Vault",
      prepareClaudeDesktopBridge: async () => ({ port: 22360, token: "secret" }),
      copy: async () => undefined,
    });

    await coordinator.refresh();
    const installation = coordinator.installAgent("codex", async () => false);
    expect(coordinator.snapshot().inspection).toEqual(ready);
    await installation;
    expect(coordinator.snapshot().inspection).toEqual(ready);
  });

  it("coalesces concurrent refreshes into one runtime inspection", async () => {
    const pending = deferred<ClaudeCodeInspection>();
    let calls = 0;
    const coordinator = new DesktopIntegrationCoordinator({
      runtime: runtime({ inspectClaudeCode: async () => { calls += 1; return pending.promise; } }),
      providerReady: () => true,
      vaultPath: "/Vault",
      prepareClaudeDesktopBridge: async () => ({ port: 22360, token: "secret" }),
      copy: async () => undefined,
    });

    const first = coordinator.refresh();
    const second = coordinator.refresh();
    expect(calls).toBe(1);
    pending.resolve(ready);
    await Promise.all([first, second]);
    expect(coordinator.snapshot().inspection).toEqual(ready);
  });

  it("coalesces concurrent setup clicks and reuses one confirmation", async () => {
    const pending = deferred<ClaudeCodeInspection>();
    let setupCalls = 0;
    let confirmCalls = 0;
    const coordinator = new DesktopIntegrationCoordinator({
      runtime: runtime({ setupClaudeCode: async () => { setupCalls += 1; return pending.promise; } }),
      providerReady: () => true,
      vaultPath: "/Vault",
      prepareClaudeDesktopBridge: async () => ({ port: 22360, token: "secret" }),
      copy: async () => undefined,
    });
    const confirm = async () => { confirmCalls += 1; return true; };

    const first = coordinator.setupClaudeCode(confirm);
    const second = coordinator.setupClaudeCode(confirm);
    await Promise.resolve();
    expect(confirmCalls).toBe(1);
    expect(setupCalls).toBe(1);
    pending.resolve(ready);
    await Promise.all([first, second]);
    expect(coordinator.snapshot().message).toContain("ready");
  });

  it("does not mutate external state when confirmation is denied", async () => {
    let setupCalls = 0;
    let bridgeCalls = 0;
    const coordinator = new DesktopIntegrationCoordinator({
      runtime: runtime({ setupClaudeCode: async () => { setupCalls += 1; return ready; } }),
      providerReady: () => true,
      vaultPath: "/Vault",
      prepareClaudeDesktopBridge: async () => { bridgeCalls += 1; return { port: 22360, token: "secret" }; },
      copy: async () => undefined,
    });

    await coordinator.setupClaudeCode(async () => false);
    await coordinator.connectClaudeDesktop(async () => false);
    expect(setupCalls).toBe(0);
    expect(bridgeCalls).toBe(0);
  });

  it("discards late refresh results after disposal", async () => {
    const pending = deferred<ClaudeCodeInspection>();
    const coordinator = new DesktopIntegrationCoordinator({
      runtime: runtime({ inspectClaudeCode: async () => pending.promise }),
      providerReady: () => true,
      vaultPath: "/Vault",
      prepareClaudeDesktopBridge: async () => ({ port: 22360, token: "secret" }),
      copy: async () => undefined,
    });
    let notifications = 0;
    coordinator.subscribe(() => { notifications += 1; });
    const refresh = coordinator.refresh();
    const beforeDispose = notifications;
    coordinator.dispose();
    pending.resolve(ready);
    await refresh;
    expect(notifications).toBe(beforeDispose);
    expect(coordinator.snapshot().inspection).toBeUndefined();
  });

  it("opens the extension with a prepared read-only bridge, asks for no token, and never shows it", async () => {
    let installInput: { port: number; token: string } | undefined;
    const copied: string[] = [];
    const coordinator = new DesktopIntegrationCoordinator({
      runtime: runtime({
        installClaudeDesktop: async (input) => {
          installInput = input;
          return {
            bundlePath: "/tmp/companion-obsidian-vault.mcpb",
            connectionPath: "/bridge.json",
            configPath: "/config.json",
          };
        },
      }),
      providerReady: () => true,
      vaultPath: "/Vault",
      vaultName: "Vault",
      prepareClaudeDesktopBridge: async () => ({ port: 22360, token: "private-bridge-token" }),
      copy: async (text) => { copied.push(text); },
    });

    await coordinator.connectClaudeDesktop(async () => true);
    expect(installInput).toEqual({ port: 22360, token: "private-bridge-token", vault: { name: "Vault", path: "/Vault" } });
    expect(copied).toEqual([]);
    expect(JSON.stringify(coordinator.snapshot())).not.toContain("private-bridge-token");
    expect(coordinator.snapshot().message).toBe(
      "Claude Desktop is showing the Obsidian vault extension. Click Install; it connects to this vault on its own.",
    );
  });

  it("keeps setup errors inline, actionable, and secret-free", async () => {
    const coordinator = new DesktopIntegrationCoordinator({
      runtime: runtime({ setupClaudeCode: async () => { throw new Error("Authorization: Bearer secret-value"); } }),
      providerReady: () => false,
      vaultPath: "/Vault",
      prepareClaudeDesktopBridge: async () => ({ port: 22360, token: "bridge-secret" }),
      copy: async () => undefined,
    });

    await coordinator.setupClaudeCode(async () => true);
    const state = coordinator.snapshot();
    expect(state.providerReady).toBe(false);
    expect(state.status).toBe("error");
    expect(state.error?.recovery).toBe("retry-claude-code");
    expect(state.error?.message).not.toContain("secret-value");
  });

  it("routes bridge startup failures to advanced bridge settings", async () => {
    const coordinator = new DesktopIntegrationCoordinator({
      runtime: runtime(),
      providerReady: () => true,
      vaultPath: "/Vault",
      prepareClaudeDesktopBridge: async () => { throw new Error("The read-only MCP bridge could not start on port 22360."); },
      copy: async () => undefined,
    });
    await coordinator.connectClaudeDesktop(async () => true);
    expect(coordinator.snapshot().error).toEqual({
      message: "The read-only MCP bridge could not start on port 22360.",
      recovery: "open-bridge-settings",
    });
  });

  it("copies a safe terminal fallback when no launcher is available", async () => {
    const copied: string[] = [];
    const coordinator = new DesktopIntegrationCoordinator({
      runtime: runtime({ openTerminalAtVault: async () => ({ opened: false, instruction: "cd '/Vault' && claude" }) }),
      providerReady: () => true,
      vaultPath: "/Vault",
      prepareClaudeDesktopBridge: async () => ({ port: 22360, token: "secret" }),
      copy: async (text) => { copied.push(text); },
    });

    await coordinator.openTerminal();
    expect(copied).toEqual(["cd '/Vault' && claude"]);
    expect(coordinator.snapshot().message).toContain("copied");
  });
});

describe("DesktopIntegrationCoordinator agent CLIs", () => {
  const codex: CliHostInspection = { host: "codex", probe: { available: true, state: "available", version: "0.162.1" }, registered: false };
  const agy: CliHostInspection = { host: "agy", probe: { available: true, state: "available", version: "1.4.3" }, registered: false };

  it("checks the agent CLIs with Claude Code and keeps their list through other actions", async () => {
    const coordinator = new DesktopIntegrationCoordinator({
      runtime: runtime({ inspectCliHosts: async () => [codex, agy] }),
      providerReady: () => true,
      vaultPath: "/Vault",
      prepareClaudeDesktopBridge: async () => ({ port: 22360, token: "secret" }),
      copy: async () => undefined,
    });
    await coordinator.refresh();
    expect(coordinator.snapshot().hosts).toEqual([codex, agy]);
    await coordinator.openTerminal();
    expect(coordinator.snapshot().hosts).toEqual([codex, agy]);
  });

  it("connects a CLI on a prepared read-only bridge for this vault and never shows the token", async () => {
    let input: unknown;
    const coordinator = new DesktopIntegrationCoordinator({
      runtime: runtime({
        inspectCliHosts: async () => [codex, agy],
        connectCliHost: async (host, bridge) => { input = { host, ...bridge }; return { ...agy, registered: true }; },
      }),
      providerReady: () => true,
      vaultPath: "/Vault",
      vaultName: "Vault",
      prepareClaudeDesktopBridge: async () => ({ port: 22360, token: "private-bridge-token" }),
      copy: async () => undefined,
    });
    await coordinator.refresh();
    await coordinator.connectCliHost("agy", async () => true);
    expect(input).toEqual({ host: "agy", port: 22360, token: "private-bridge-token", vault: { name: "Vault", path: "/Vault" } });
    const state = coordinator.snapshot();
    expect(state.hosts).toEqual([codex, { ...agy, registered: true }]);
    expect(state.message).toContain("Antigravity has the vault tools as obsidian-vault");
    expect(JSON.stringify(state)).not.toContain("private-bridge-token");
  });

  it("does nothing when the confirmation is declined, and offers a retry for the CLI that failed", async () => {
    let calls = 0;
    const coordinator = new DesktopIntegrationCoordinator({
      runtime: runtime({ connectCliHost: async () => { calls += 1; throw new Error("Codex did not list obsidian-vault after it was added."); } }),
      providerReady: () => true,
      vaultPath: "/Vault",
      prepareClaudeDesktopBridge: async () => ({ port: 22360, token: "secret" }),
      copy: async () => undefined,
    });
    await coordinator.connectCliHost("codex", async () => false);
    expect(calls).toBe(0);
    await coordinator.connectCliHost("codex", async () => true);
    expect(coordinator.snapshot().error).toEqual({ message: "Codex did not list obsidian-vault after it was added.", recovery: "retry-codex" });
  });
});
