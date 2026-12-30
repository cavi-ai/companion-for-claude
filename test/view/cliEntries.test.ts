import { describe, expect, it } from "vitest";
import { acpBackendFor } from "../../src/cli/backends/acp";
import { CliProvider } from "../../src/providers/cliProvider";
import type { ProviderRouter } from "../../src/providers/router";
import { cliEntries } from "../../src/view/chat/cliEntries";

describe("cliEntries", () => {
  it("offers the ACP agent only once a command is set", () => {
    let command = "";
    const router = { acpCli: new CliProvider(acpBackendFor(() => command), null) } as unknown as ProviderRouter;
    expect(cliEntries(router)).toEqual([]);
    command = "agent --acp";
    expect(cliEntries(router).map(({ backend }) => backend.id)).toEqual(["acp-cli"]);
  });
});
