import {
  classifyEndpoint,
  isLiteralLocalEndpoint,
  sanitizeEndpointForDisplay,
  type EndpointClassification,
} from "../net/urlPolicy";

export {
  classifyEndpoint,
  isLiteralLocalEndpoint,
  sanitizeEndpointForDisplay,
  type EndpointClassification,
};

export type UtilityBackend = "claude" | "ollama" | "custom";
export type UtilityFallbackApproval = "allow" | "deny";

export interface UtilityRuntimePolicy {
  backend: UtilityBackend;
  endpoint?: string;
  claudeEndpoint?: string;
  isMobile: boolean;
  claudeAvailable: boolean;
  fallbackApproval?: UtilityFallbackApproval;
}

export type UtilityRuntimeResolution =
  | { state: "configured-provider"; backend: UtilityBackend }
  | { state: "unavailable-loopback"; backend: Exclude<UtilityBackend, "claude">; endpoint: string }
  | {
      state: "approved-Claude-fallback";
      backend: "claude";
      configuredBackend: Exclude<UtilityBackend, "claude">;
      endpoint: string;
    }
  | {
      state: "unavailable-without-Claude";
      backend: UtilityBackend;
      endpoint: string;
      reason: "claude-unavailable" | "fallback-denied" | "invalid-endpoint" | "mobile-local-endpoint";
    };

export type UnavailableUtilityResolution = Exclude<
  UtilityRuntimeResolution,
  { state: "configured-provider" | "approved-Claude-fallback" }
>;

export class UtilityUnavailableError extends Error {
  constructor(
    message: string,
    readonly resolution: UnavailableUtilityResolution,
  ) {
    super(message);
    this.name = "UtilityUnavailableError";
  }
}

export function resolveUtilityForRuntime(policy: UtilityRuntimePolicy): UtilityRuntimeResolution {
  const rawEndpoint = policy.endpoint ?? (policy.backend === "claude" ? "https://api.anthropic.com" : "");
  const endpoint = sanitizeEndpointForDisplay(rawEndpoint);
  const classification = classifyEndpoint(rawEndpoint);
  if (classification === "invalid") {
    return { state: "unavailable-without-Claude", backend: policy.backend, endpoint, reason: "invalid-endpoint" };
  }
  if (policy.backend === "claude") {
    if (!policy.claudeAvailable) {
      return { state: "unavailable-without-Claude", backend: policy.backend, endpoint, reason: "claude-unavailable" };
    }
    if (policy.isMobile && (classification === "loopback" || classification === "wildcard-local")) {
      return { state: "unavailable-without-Claude", backend: policy.backend, endpoint, reason: "mobile-local-endpoint" };
    }
    return { state: "configured-provider", backend: policy.backend };
  }
  if (!policy.isMobile) return { state: "configured-provider", backend: policy.backend };
  if (classification === "lan" || classification === "remote") {
    return { state: "configured-provider", backend: policy.backend };
  }
  if (!policy.claudeAvailable) {
    return { state: "unavailable-without-Claude", backend: policy.backend, endpoint, reason: "claude-unavailable" };
  }
  const rawClaudeEndpoint = policy.claudeEndpoint ?? "https://api.anthropic.com";
  const claudeEndpoint = sanitizeEndpointForDisplay(rawClaudeEndpoint);
  const claudeClassification = classifyEndpoint(rawClaudeEndpoint);
  if (claudeClassification === "invalid") {
    return { state: "unavailable-without-Claude", backend: "claude", endpoint: claudeEndpoint, reason: "invalid-endpoint" };
  }
  if (claudeClassification === "loopback" || claudeClassification === "wildcard-local") {
    return { state: "unavailable-without-Claude", backend: "claude", endpoint: claudeEndpoint, reason: "mobile-local-endpoint" };
  }
  if (policy.fallbackApproval === "allow") {
    return {
      state: "approved-Claude-fallback",
      backend: "claude",
      configuredBackend: policy.backend,
      endpoint,
    };
  }
  if (policy.fallbackApproval === "deny") {
    return { state: "unavailable-without-Claude", backend: policy.backend, endpoint, reason: "fallback-denied" };
  }
  return { state: "unavailable-loopback", backend: policy.backend, endpoint };
}
