// The one sentence every surface shows for a CLI that cannot run chat turns yet, and for one that can.

import type { CliBackend } from "./backends/types";

/** What the check found wrong, or how to sign in when it found nothing else. */
export function cliNotReadyText(backend: Pick<CliBackend, "label" | "signInHint" | "protocol">, probe: { problem?: string } | null | undefined): string {
  if (backend.protocol && !backend.protocol.commandLine().trim()) return `Set the ${backend.label} command in Companion settings → Provider & model.`;
  const hint = backend.signInHint;
  return probe?.problem ?? `${backend.label} is not signed in. ${hint.charAt(0).toUpperCase()}${hint.slice(1)} in a terminal.`;
}

/** A protocol agent names itself; whether it needs a sign-in is not always known. */
export function cliReadyText(backend: Pick<CliBackend, "label" | "protocol">, probe: { executable: string; version: string; method: string }): string {
  if (backend.protocol) return [`${probe.method} ${probe.version}`.trim(), "answers as an ACP agent", probe.executable].join(" · ");
  return `${backend.label} ${probe.version} · signed in via ${probe.method || "unknown"} · ${probe.executable}`;
}
