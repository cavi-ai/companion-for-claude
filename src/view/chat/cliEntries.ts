import { agyBackend } from "../../cli/backends/agy";
import { claudeBackend } from "../../cli/backends/claude";
import { codexBackend } from "../../cli/backends/codex";
import { opencodeBackend } from "../../cli/backends/opencode";
import type { CliBackend, CliSignInProvider } from "../../cli/backends/types";
import type { CliProvider } from "../../providers/cliProvider";
import type { ProviderRouter } from "../../providers/router";

/** Pair each exposed CLI provider with its backend metadata; omit absent providers and an ACP agent without a command. */
export function cliEntries(router: ProviderRouter): { backend: CliBackend; provider: CliSignInProvider }[] {
  const acp = (router as { acpCli?: CliProvider }).acpCli;
  const acpEntry: [CliBackend, CliSignInProvider][] = acp?.backend.protocol?.commandLine().trim() ? [[acp.backend, acp]] : [];
  const candidates: [CliBackend, CliSignInProvider | undefined][] = [
    [claudeBackend, router.claudeCli],
    [codexBackend, (router as { codexCli?: CliSignInProvider }).codexCli],
    [opencodeBackend, (router as { opencodeCli?: CliSignInProvider }).opencodeCli],
    [agyBackend, (router as { agyCli?: CliSignInProvider }).agyCli],
    ...acpEntry,
  ];
  return candidates.filter((entry): entry is [CliBackend, CliSignInProvider] => entry[1] != null).map(([backend, provider]) => ({ backend, provider }));
}
