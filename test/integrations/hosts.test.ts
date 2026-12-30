import { describe, expect, it } from "vitest";
import { acpHosts, AGENT_HOSTS, bridgeHosts, hostForChatBackend, snippetHosts } from "../../src/integrations/hosts";
import { CLI_HOSTS, CLI_HOST_LABELS } from "../../src/integrations/cliHosts";
import { chatBackendOptions } from "../../src/providers/runtimeBackend";

describe("agent host registry", () => {
  it("resolves every CLI chat backend the picker offers to the host that runs it", () => {
    const ids = Object.keys(chatBackendOptions(false)).filter((id) => id.endsWith("-cli"));
    expect(ids).toEqual(["claude-cli", "codex-cli", "opencode-cli", "agy-cli", "acp-cli"]);
    for (const id of ids) expect(hostForChatBackend(id)?.chat?.id).toBe(id);
  });

  it("offers an ACP command only for hosts that document one", () => {
    expect(acpHosts().map((host) => [host.id, host.acpCommand])).toEqual([["opencode", "opencode acp"], ["gemini-cli", "gemini --acp"]]);
  });

  it("resolves no host for a backend that is not a CLI", () => {
    for (const id of ["claude", "local", "auto", "custom", "device"]) expect(hostForChatBackend(id)).toBeUndefined();
  });

  it("gives every host that registers the bridge a connection snippet", () => {
    expect(bridgeHosts().map((host) => host.bridge.host)).toEqual([...CLI_HOSTS]);
    const withSnippet = new Set(snippetHosts().map((host) => host.id));
    for (const host of bridgeHosts()) {
      expect(withSnippet.has(host.id)).toBe(true);
      expect(host.label).toBe(CLI_HOST_LABELS[host.bridge.host]);
    }
  });

  it("points every snippet at the loopback bridge with the bearer token", () => {
    for (const { snippet } of snippetHosts()) {
      const text = snippet.build({ port: 4321, token: "tok-1" });
      expect(text).toContain("http://127.0.0.1:4321/mcp");
      expect(text).toContain("Bearer tok-1");
    }
  });

  it("installs the vault plugin from the marketplace only through Claude Code", () => {
    expect(AGENT_HOSTS.filter((host) => host.install?.route === "marketplace").map((host) => host.id)).toEqual(["claude-code"]);
  });
});
