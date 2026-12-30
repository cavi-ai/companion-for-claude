// Whether a chat send would certainly fail without user configuration.
// Pure + testable; the ChatView setup card and send gate both key off this.

export interface SetupInputs {
  backend: "claude" | "local" | "auto" | "custom" | "device" | "claude-cli" | "codex-cli" | "opencode-cli" | "agy-cli" | "acp-cli";
  hasAnthropicCredential: boolean;
  /** Claude Code binary found and signed in (desktop). */
  hasClaudeCli?: boolean;
  /** Codex binary found and signed in (desktop). */
  hasCodexCli?: boolean;
  /** OpenCode binary found and signed in (desktop). */
  hasOpencodeCli?: boolean;
  /** Antigravity binary found and signed in (desktop). */
  hasAgyCli?: boolean;
  /** The configured ACP agent starts and is not signed out (desktop). */
  hasAcpCli?: boolean;
}

interface CliSignedIn { hasCredentials(): boolean }

/** Builds the gate inputs from a router; tolerates a router missing a CLI provider. */
export function credentialSetupInputs(router: {
  chatBackend: SetupInputs["backend"];
  anthropic?: CliSignedIn | undefined;
  claudeCli?: CliSignedIn | undefined;
  codexCli?: CliSignedIn | undefined;
  opencodeCli?: CliSignedIn | undefined;
  agyCli?: CliSignedIn | undefined;
  acpCli?: CliSignedIn | undefined;
}): SetupInputs {
  return {
    backend: router.chatBackend,
    hasAnthropicCredential: router.anthropic?.hasCredentials() ?? false,
    hasClaudeCli: router.claudeCli?.hasCredentials() ?? false,
    hasCodexCli: router.codexCli?.hasCredentials() ?? false,
    hasOpencodeCli: router.opencodeCli?.hasCredentials() ?? false,
    hasAgyCli: router.agyCli?.hasCredentials() ?? false,
    hasAcpCli: router.acpCli?.hasCredentials() ?? false,
  };
}

/**
 * True when the user must add a credential before chatting. "local" never
 * gates (the host has a default and reachability is a runtime concern, not a
 * setup one); "claude" and "auto" both start their first attempt on Anthropic.
 */
export function needsCredentialSetup(s: SetupInputs): boolean {
  // Local backends never need an Anthropic credential.
  if (s.backend === "local" || s.backend === "custom" || s.backend === "device") return false;
  if (s.backend === "claude-cli") return s.hasClaudeCli !== true;
  if (s.backend === "codex-cli") return s.hasCodexCli !== true;
  if (s.backend === "opencode-cli") return s.hasOpencodeCli !== true;
  if (s.backend === "agy-cli") return s.hasAgyCli !== true;
  if (s.backend === "acp-cli") return s.hasAcpCli !== true;
  return !s.hasAnthropicCredential;
}
