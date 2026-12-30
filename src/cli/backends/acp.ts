// Backend for any agent that speaks the Agent Client Protocol over stdio, started with the command the user configured.

import { AcpAgentProcess, endAgent } from "../acp/agentProcess";
import { AcpClient } from "../acp/client";
import type { CliModel } from "../modelDiscovery";
import type { CliChild } from "../session";
import type { CliEvent } from "../streamJson";
import type { CliBackend } from "./types";

/** An agent started through a package runner may download itself first. */
const CHECK_TIMEOUT_MS = 30_000;

/** Splits a command line on spaces outside quotes. A backslash escapes only a double quote, so Windows paths stay intact. */
export function splitCommandLine(line: string): string[] {
  const words: string[] = [];
  let word: string | null = null;
  let quote = "";
  for (let i = 0; i < line.length; i++) {
    const char = line[i]!;
    if (char === "\\" && quote !== "'" && line[i + 1] === '"') { word = (word ?? "") + '"'; i++; }
    else if (quote) { if (char === quote) quote = ""; else word = (word ?? "") + char; }
    else if (char === '"' || char === "'") { quote = char; word ??= ""; }
    else if (/\s/.test(char)) { if (word !== null) words.push(word); word = null; }
    else word = (word ?? "") + char;
  }
  if (word !== null) words.push(word);
  return words;
}

/** Runs one exchange with a fresh agent process that takes no prompt, and always ends the process. */
async function exchange<T>(spawn: () => CliChild, run: (client: AcpClient) => Promise<T>): Promise<T> {
  const child = spawn();
  child.stderr.on("data", () => undefined);
  const client = new AcpClient(child, { update: () => undefined, permission: async () => ({ outcome: "cancelled" }) });
  let timer: number | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = window.setTimeout(() => reject(new Error("The agent did not answer in time.")), CHECK_TIMEOUT_MS);
  });
  try {
    return await Promise.race([late, client.initialize().then(() => run(client))]);
  } finally {
    window.clearTimeout(timer);
    endAgent(child);
  }
}

export function acpBackendFor(commandLine: () => string, sessionScope?: string): CliBackend {
  const args = (): string[] => splitCommandLine(commandLine()).slice(1);
  return {
    id: "acp-cli",
    label: "ACP agent",
    get binary() { return splitCommandLine(commandLine())[0] ?? ""; },
    processModel: "persistent",
    supportsPermissionPrompt: false,
    supportsMcp: true,
    signInHint: "sign in with the agent's own command",
    probe: async () => ({ loggedIn: false, method: "" }),
    buildArgv: args,
    buildCompletionArgv: args,
    parseLine: (line) => [JSON.parse(line) as CliEvent],
    protocol: {
      commandLine,
      ...(sessionScope ? { sessionScope } : {}),
      async probe(spawn) {
        try {
          return await exchange(spawn, async (client) => ({ loggedIn: await client.signedIn(), method: client.name, version: client.version }));
        } catch (error) {
          return { loggedIn: false, method: "", problem: `The configured command did not start an ACP agent. ${error instanceof Error ? error.message : String(error)}` };
        }
      },
      listModels: (spawn, cwd): Promise<CliModel[]> => exchange(spawn, (client) => client.models(cwd)),
      connect: (child, options) => new AcpAgentProcess(child, options),
    },
  };
}

/** The backend's identity for lists and labels; it has no command of its own. */
export const acpBackend: CliBackend = acpBackendFor(() => "");
