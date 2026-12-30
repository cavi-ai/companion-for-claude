import { describe, it, expect } from "vitest";
import { credentialSetupInputs, needsCredentialSetup } from "../src/providers/setupState";

describe("needsCredentialSetup", () => {
  it("gates the claude backend when no Anthropic credential exists", () => {
    expect(needsCredentialSetup({ backend: "claude", hasAnthropicCredential: false })).toBe(true);
    expect(needsCredentialSetup({ backend: "claude", hasAnthropicCredential: true })).toBe(false);
  });
  it("gates auto the same way — auto starts on Anthropic", () => {
    expect(needsCredentialSetup({ backend: "auto", hasAnthropicCredential: false })).toBe(true);
    expect(needsCredentialSetup({ backend: "auto", hasAnthropicCredential: true })).toBe(false);
  });
  it("never gates the local backend — the Ollama host is always configured", () => {
    expect(needsCredentialSetup({ backend: "local", hasAnthropicCredential: false })).toBe(false);
  });
});

describe("needsCredentialSetup — claude-cli", () => {
  it("gates claude-cli on the CLI being available and signed in, never on a key", () => {
    expect(needsCredentialSetup({ backend: "claude-cli", hasAnthropicCredential: false, hasClaudeCli: true })).toBe(false);
    expect(needsCredentialSetup({ backend: "claude-cli", hasAnthropicCredential: true, hasClaudeCli: false })).toBe(true);
    expect(needsCredentialSetup({ backend: "claude", hasAnthropicCredential: false, hasClaudeCli: true })).toBe(true);
  });
});

describe("credentialSetupInputs", () => {
  const signed = (v: boolean) => ({ hasCredentials: () => v });

  it("reads each provider and treats a missing CLI provider as signed out", () => {
    const inputs = credentialSetupInputs({ chatBackend: "claude-cli", anthropic: signed(false), claudeCli: signed(true) });
    expect(inputs).toEqual({ backend: "claude-cli", hasAnthropicCredential: false, hasClaudeCli: true, hasCodexCli: false, hasOpencodeCli: false, hasAgyCli: false, hasAcpCli: false });
    expect(needsCredentialSetup({ backend: "agy-cli", hasAnthropicCredential: true, hasAgyCli: false })).toBe(true);
    expect(needsCredentialSetup({ backend: "agy-cli", hasAnthropicCredential: false, hasAgyCli: true })).toBe(false);
    expect(needsCredentialSetup(inputs)).toBe(false);
    expect(needsCredentialSetup(credentialSetupInputs({ chatBackend: "codex-cli", anthropic: signed(true) }))).toBe(true);
  });
});
