import { describe, expect, it } from "vitest";
import { agyBackend } from "../../../src/cli/backends/agy";
import { codexBackend } from "../../../src/cli/backends/codex";
import { opencodeBackend } from "../../../src/cli/backends/opencode";
import { mcpConfigJson } from "../../../src/cli/argv";

const AGY_HELP = `Usage of agy:
  -conversation string
    	resume a conversation by ID
  -disable-slash-commands
    	disable slash command and skill expansion in print mode
  -model string
    	select model
  -output-format string
    	output format for print mode
  -p	alias of -print
  -print string
    	run one prompt non-interactively
  -sandbox
    	run in terminal sandbox
`;

const OPENCODE_HELP = `USAGE
  opencode run [flags] [<message...>]

FLAGS
  \x1b[1m--session, -s string\x1b[0m    Session ID to continue
  \x1b[1m--model, -m string\x1b[0m      Model to use in the format provider/model
  \x1b[1m--format choice\x1b[0m         Output format
  \x1b[1m--archived\x1b[0m              Create the session archived
  \x1b[1m--title string\x1b[0m          Session title

GLOBAL FLAGS
  \x1b[1m--standalone\x1b[0m            Run a private server
`;

const OPENCODE_AUTH = JSON.stringify([{ id: "a", name: "A", connections: [{ type: "env", name: "A_API_KEY" }] }]);

const answering = (help: string, auth: string, code = 0) => async (argv: string[]) =>
  argv.at(-1) === "--help" ? { stdout: "", stderr: help, code } : { stdout: auth, code: 0 };

const AGY_MODELS = JSON.stringify({ command: { data: { models: [{ id: "m", label: "M" }] } } });

describe("required CLI flags", () => {
  it.each([codexBackend, opencodeBackend, agyBackend])("$label requires exactly the flags its argv passes", (backend) => {
    const argv = [
      ...backend.buildArgv({
        model: "m", systemPromptFile: "", mcpConfigJson: mcpConfigJson(1, "t"), allowedTools: [], maxTurns: 1,
        cwd: "/v", resumeSessionId: "s", message: "hi",
      }),
      ...backend.buildCompletionArgv({ model: "m", cwd: "/v", message: "hi" }),
    ];
    const flags = argv.filter((arg) => /^-{1,2}[A-Za-z]/.test(arg)).map((arg) => arg.split("=")[0]);
    expect([...new Set(flags)].sort()).toEqual([...(backend.requiredFlags ?? [])].sort());
  });

  it("accepts Go-style single-dash help on stderr and names a flag that is gone", async () => {
    expect(await agyBackend.probe(answering(AGY_HELP, AGY_MODELS), "1.4.3")).toEqual({ loggedIn: true, method: "Antigravity" });
    const status = await agyBackend.probe(answering(AGY_HELP.replace("-disable-slash-commands", "-no-commands"), AGY_MODELS), "1.4.3");
    expect(status.loggedIn).toBe(false);
    expect(status.problem).toContain("Antigravity 1.4.3");
    expect(status.problem).toContain("--disable-slash-commands");
  });

  it("reads styled help and names every missing flag", async () => {
    expect(await opencodeBackend.probe(answering(OPENCODE_HELP, OPENCODE_AUTH), "8.8.8")).toEqual({ loggedIn: true, method: "1 credential" });
    const help = OPENCODE_HELP.split("\n").filter((line) => !/--(standalone|archived)/.test(line)).join("\n");
    const status = await opencodeBackend.probe(answering(help, OPENCODE_AUTH), "9.0.0");
    expect(status.loggedIn).toBe(false);
    expect(status.problem).toContain("--standalone, --archived");
  });

  it("leaves the sign-in status alone when the help command fails or lists no options", async () => {
    expect((await opencodeBackend.probe(answering(OPENCODE_HELP.replace("--archived", "--x"), OPENCODE_AUTH, 1), "1.0.0")).loggedIn).toBe(true);
    expect((await opencodeBackend.probe(answering("opencode", OPENCODE_AUTH), "1.0.0")).loggedIn).toBe(true);
  });
});
