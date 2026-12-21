// Zero-context-tax CLI for cross-project vault recall over Companion's loopback
// MCP bridge. Pure module: exports the per-platform script path and the
// dependency-free Node ESM source written to disk.

import { COMPANION_APP_DIR, companionDataDir } from "../integrations/bridgePaths";
import {
  BRIDGE_LAUNCH_OBSIDIAN_SOURCE,
  BRIDGE_LOOPBACK_CHECK_SOURCE,
  BRIDGE_PARSE_MESSAGES_SOURCE,
  bridgeDataDirExpression,
} from "../integrations/bridgeClientSource";
import type { DesktopPlatform } from "../integrations/desktop";

export { companionDataDir };

const CONNECTION_FILE = "bridge.json";
export const VAULT_CLI_SCRIPT_NAME = "companion-vault.mjs";

/** Where Companion installs the standalone `companion-vault.mjs` CLI script. */
export function vaultCliScriptPath(
  platform: DesktopPlatform,
  homeDir: string,
  env: Record<string, string | undefined> = {},
): string {
  const dir = companionDataDir(platform, homeDir, env);
  return platform === "win32"
    ? `${dir}\\bin\\${VAULT_CLI_SCRIPT_NAME}`
    : `${dir}/bin/${VAULT_CLI_SCRIPT_NAME}`;
}

/** Standalone, zero-dependency Node ESM script (Node 18+ built-in fetch). */
export const COMPANION_VAULT_CLI_SOURCE = String.raw`#!/usr/bin/env node
// Companion for Claude: cross-project vault recall CLI over the loopback MCP bridge.
// Never prints bearer tokens to stdout, stderr, or errors.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

const CONNECTION_FILE = "${CONNECTION_FILE}";
const LENS_FILE = ".vault-lens.json";
const LAUNCH_WAIT_MS = 30000;
const RETRY_MS = 500;
const VALID_CURATION = new Set(["inbox", "promoted", "rejected"]);
const FORBIDDEN_LENS_KEYS = new Set(["token", "url", "connection", "authorization", "headers"]);
const SETUP_STEPS = [
  "Open Obsidian.",
  "Go to Settings -> Companion for Claude -> Desktop integrations.",
  "Enable the MCP bridge and install or connect the vault skill / desktop integration.",
];

class CliError extends Error {
  constructor(message, code, exitCode = 1) {
    super(message);
    this.code = code;
    this.exitCode = exitCode;
  }
}

function dataDir() {
  return ${bridgeDataDirExpression(COMPANION_APP_DIR)};
}

${BRIDGE_LOOPBACK_CHECK_SOURCE}

function redact(text, secret) {
  const s = String(text ?? "");
  return secret ? s.split(secret).join("[REDACTED]") : s;
}

function readJson(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function discoverVaults(baseDir) {
  const found = [];
  const defaultPath = path.join(baseDir, CONNECTION_FILE);
  const def = readJson(defaultPath);
  if (def && typeof def.url === "string" && def.url) {
    found.push({
      name: typeof def.vault === "string" && def.vault ? def.vault : "default",
      path: defaultPath,
      vaultPath: typeof def.vaultPath === "string" ? def.vaultPath : undefined,
      url: def.url,
      default: true,
    });
  }
  const vaultsDir = path.join(baseDir, "vaults");
  try {
    for (const entry of fs.readdirSync(vaultsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const filePath = path.join(vaultsDir, entry.name, CONNECTION_FILE);
      const data = readJson(filePath);
      if (!data || typeof data.url !== "string" || !data.url) continue;
      found.push({
        name: typeof data.vault === "string" && data.vault ? data.vault : entry.name,
        path: filePath,
        vaultPath: typeof data.vaultPath === "string" ? data.vaultPath : undefined,
        url: data.url,
        default: false,
      });
    }
  } catch {
    // No vaults directory yet.
  }
  return found;
}

function isSafeVaultName(name) {
  if (typeof name !== "string" || !name.trim() || /^[. ]+$/.test(name.trim())) return false;
  return !name.includes("/") && !name.includes("\\") && !name.includes("\0");
}

function resolveConnectionPath(opts, baseDir) {
  if (opts.connection) return path.resolve(opts.connection);
  if (opts.vault) {
    if (!isSafeVaultName(opts.vault)) {
      throw new CliError("Invalid vault name.", "INVALID_VAULT", 2);
    }
    const wanted = opts.vault.toLowerCase();
    const all = discoverVaults(baseDir);
    const exact = all.find((v) => v.name.toLowerCase() === wanted);
    if (exact) return exact.path;
    const prefix = all.find((v) => path.basename(path.dirname(v.path)).toLowerCase().startsWith(wanted + "-"));
    if (prefix) return prefix.path;
    return path.join(baseDir, "vaults", opts.vault, CONNECTION_FILE);
  }
  return path.join(baseDir, CONNECTION_FILE);
}

function loadConnection(connPath) {
  const value = readJson(connPath);
  if (!value || typeof value.url !== "string" || !value.url || typeof value.token !== "string" || !value.token) {
    return null;
  }
  if (!isLoopbackBridgeUrl(value.url)) {
    throw new CliError("Refused non-loopback bridge URL in connection file.", "NON_LOOPBACK_URL", 2);
  }
  return {
    url: value.url,
    token: value.token,
    vault: typeof value.vault === "string" ? value.vault : undefined,
    vaultPath: typeof value.vaultPath === "string" ? value.vaultPath : undefined,
    path: connPath,
  };
}

function loadVaultLens(startDir) {
  let dir = path.resolve(startDir);
  while (true) {
    const candidate = path.join(dir, LENS_FILE);
    if (fs.existsSync(candidate)) {
      const parsed = readJson(candidate);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new CliError("Invalid .vault-lens.json: expected a JSON object.", "UNSAFE_LENS", 2);
      }
      for (const key of Object.keys(parsed)) {
        if (FORBIDDEN_LENS_KEYS.has(key.toLowerCase())) {
          throw new CliError("Refused .vault-lens.json containing forbidden key: " + key, "UNSAFE_LENS", 2);
        }
      }
      const lens = {};
      if (parsed.vault !== undefined) {
        if (typeof parsed.vault !== "string" || !isSafeVaultName(parsed.vault)) {
          throw new CliError("Invalid vault in .vault-lens.json.", "UNSAFE_LENS", 2);
        }
        lens.vault = parsed.vault;
      }
      for (const field of ["tag", "type", "project"]) {
        if (parsed[field] !== undefined) {
          if (typeof parsed[field] !== "string") {
            throw new CliError("Invalid " + field + " in .vault-lens.json.", "UNSAFE_LENS", 2);
          }
          lens[field] = parsed[field];
        }
      }
      if (parsed.curation !== undefined) {
        const cur = typeof parsed.curation === "string" ? parsed.curation.trim().toLowerCase() : "";
        if (!VALID_CURATION.has(cur)) {
          throw new CliError("Invalid curation in .vault-lens.json (expected inbox, promoted, or rejected).", "UNSAFE_LENS", 2);
        }
        lens.curation = cur;
      }
      if (parsed.limit !== undefined) {
        if (typeof parsed.limit !== "number" || !Number.isFinite(parsed.limit) || parsed.limit <= 0) {
          throw new CliError("Invalid limit in .vault-lens.json (expected positive integer).", "UNSAFE_LENS", 2);
        }
        lens.limit = String(Math.trunc(parsed.limit));
      }
      return lens;
    }
    if (fs.existsSync(path.join(dir, ".git"))) return null;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function applyLens(opts, lens) {
  if (!lens) return;
  if (!opts.vault && lens.vault !== undefined) opts.vault = lens.vault;
  for (const field of ["tag", "type", "project", "curation", "limit"]) {
    if (opts.flags[field] === undefined && lens[field] !== undefined) {
      opts.flags[field] = lens[field];
    }
  }
}

function parseArgs(raw) {
  const opts = { vault: undefined, connection: undefined, noLaunch: false, noLens: false, json: false, flags: {} };
  const positional = [];
  for (let i = 0; i < raw.length; i += 1) {
    const arg = raw[i];
    if (arg === "--help" || arg === "-h") return { opts, command: "help", rest: [] };
    if (arg === "--no-launch") { opts.noLaunch = true; continue; }
    if (arg === "--no-lens") { opts.noLens = true; continue; }
    if (arg === "--json") { opts.json = true; continue; }
    if (arg === "--vault") { opts.vault = raw[++i]; continue; }
    if (arg === "--connection") { opts.connection = raw[++i]; continue; }
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = raw[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        opts.flags[key] = next;
        i += 1;
      } else {
        opts.flags[key] = "true";
      }
      continue;
    }
    positional.push(arg);
  }
  return { opts, command: positional[0] || "status", rest: positional.slice(1) };
}

function parsePosInt(value, flagName) {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isFinite(n) || Math.trunc(n) < 0) {
    throw new CliError("Invalid --" + flagName + " value: " + value, "BAD_ARG", 1);
  }
  return Math.trunc(n);
}

${BRIDGE_LAUNCH_OBSIDIAN_SOURCE}

${BRIDGE_PARSE_MESSAGES_SOURCE}

function createClient(conn) {
  let session = null;

  async function post(message) {
    const headers = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: "Bearer " + conn.token,
    };
    if (session) headers["mcp-session-id"] = session;
    let response;
    try {
      response = await fetch(conn.url, { method: "POST", headers, body: JSON.stringify(message) });
    } catch {
      throw new CliError("Obsidian is closed or Companion's MCP bridge is unreachable (" + conn.url + ").", "UNREACHABLE", 2);
    }
    if (response.status === 401) {
      await response.text();
      throw new CliError("Companion's MCP bridge rejected the credentials.", "UNAUTHORIZED", 2);
    }
    const sid = response.headers.get("mcp-session-id");
    if (sid) session = sid;
    return response;
  }

  async function init() {
    session = null;
    const protocolVersion = "2025-06-18";
    const response = await post({
      jsonrpc: "2.0",
      id: "cv-init",
      method: "initialize",
      params: {
        protocolVersion,
        capabilities: {},
        clientInfo: { name: "companion-vault-cli", version: "1.0.0" },
      },
    });
    if (!response.ok) {
      await response.text();
      throw new CliError("Bridge initialize failed with HTTP " + response.status + ".", "HTTP_ERROR", 2);
    }
    const messages = await parseMessages(response);
    const answer = messages.find((m) => m && m.id === "cv-init");
    const { protocolVersion: negotiatedVersion, capabilities, serverInfo } = answer?.result ?? {};
    if (
      answer?.jsonrpc !== "2.0" || answer.error !== undefined || negotiatedVersion !== protocolVersion ||
      !capabilities || typeof capabilities !== "object" || Array.isArray(capabilities) ||
      typeof serverInfo?.name !== "string" || typeof serverInfo.version !== "string"
    ) {
      throw new CliError("Bridge sent no valid MCP initialize result.", "BAD_RESPONSE", 2);
    }
    const ack = await post({ jsonrpc: "2.0", method: "notifications/initialized" });
    await ack.text();
    if (ack.status !== 202) {
      throw new CliError("Bridge initialized notification failed with HTTP " + ack.status + ".", "HTTP_ERROR", 2);
    }
    return serverInfo;
  }

  async function rpc(method, params, id) {
    if (!session) await init();
    let response = await post({ jsonrpc: "2.0", id, method, params });
    if (response.status === 404) {
      await response.text();
      await init();
      response = await post({ jsonrpc: "2.0", id, method, params });
    }
    if (!response.ok) {
      await response.text();
      throw new CliError("Bridge returned HTTP " + response.status + ".", "HTTP_ERROR", 1);
    }
    const messages = await parseMessages(response);
    const answer = messages.find((m) => m && m.id === id);
    if (!answer) throw new CliError("Bridge sent no JSON-RPC response.", "BAD_RESPONSE", 1);
    return answer;
  }

  return { init, rpc };
}

async function withBridge(connPath, opts, fn) {
  let conn = loadConnection(connPath);
  if (!conn) {
    throw new CliError("Companion MCP bridge connection file is missing or incomplete.", "MISSING_BRIDGE", 2);
  }
  const runOnce = async () => {
    const client = createClient(conn);
    return fn(client, conn);
  };
  try {
    return await runOnce();
  } catch (err) {
    if (!(err instanceof CliError) || err.code !== "UNREACHABLE" || opts.noLaunch) throw err;
    const launched = await launchObsidian(conn.vault || opts.vault);
    if (!launched) throw err;
    const deadline = Date.now() + LAUNCH_WAIT_MS;
    let last = err;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
      const refreshed = loadConnection(connPath);
      if (refreshed) conn = refreshed;
      try {
        return await runOnce();
      } catch (next) {
        if (!(next instanceof CliError) || next.code !== "UNREACHABLE") throw next;
        last = next;
      }
    }
    throw last;
  }
}

function writeJson(obj) {
  process.stdout.write(JSON.stringify(obj, null, 2) + "\n");
}

function printToolResult(answer, opts, secret) {
  if (answer.error) {
    throw new CliError(redact(answer.error.message || "Tool call failed", secret), "RPC_ERROR", 1);
  }
  const result = answer.result || {};
  if (result.isError) {
    const errText = Array.isArray(result.content)
      ? result.content.filter((c) => c && c.type === "text").map((c) => c.text).join("\n")
      : "Tool returned an error.";
    throw new CliError(redact(errText, secret), "TOOL_ERROR", 1);
  }
  if (opts.json) {
    const payload = result.structuredContent !== undefined ? result.structuredContent : result;
    process.stdout.write(redact(JSON.stringify(payload, null, 2), secret) + "\n");
    return;
  }
  const text = Array.isArray(result.content)
    ? result.content.filter((c) => c && c.type === "text").map((c) => c.text).join("\n")
    : JSON.stringify(result, null, 2);
  process.stdout.write(redact(text, secret) + "\n");
}

function usageText() {
  return [
    "Usage: companion-vault <command> [args] [--vault NAME] [--connection FILE] [--no-launch] [--no-lens] [--json]",
    "Commands:",
    "  status | vaults | tags",
    "  search <query> [--tag T] [--type T] [--project P] [--curation inbox|promoted|rejected] [--limit N]",
    "  related <path> [--limit N]",
    "  read <path> [--offset N] [--max-chars N]",
    "  list [--folder F] [--limit N] [--cursor C]",
    "  curate <path> <inbox|promoted|rejected>",
    "  active | memory | research <project>",
    "Optional repo-local defaults: .vault-lens.json (vault, tag, type, project, curation, limit; never credentials).",
  ].join("\n");
}

async function main() {
  const { opts, command, rest } = parseArgs(process.argv.slice(2));
  const baseDir = dataDir();
  let connPath = path.join(baseDir, CONNECTION_FILE);
  let activeSecret = "";

  try {
    if (command === "help") {
      process.stdout.write(usageText() + "\n");
      return;
    }

    if (!opts.noLens && command !== "vaults") {
      applyLens(opts, loadVaultLens(process.cwd()));
    }
    connPath = resolveConnectionPath(opts, baseDir);

    if (command === "vaults") {
      writeJson({ vaults: discoverVaults(baseDir) });
      return;
    }

    if (command === "status") {
      const conn = loadConnection(connPath);
      if (!conn) {
        writeJson({
          ok: false,
          code: "MISSING_BRIDGE",
          connectionPath: connPath,
          message: "Companion MCP bridge connection file is missing or incomplete.",
          setup: SETUP_STEPS,
        });
        process.exitCode = 2;
        return;
      }
      activeSecret = conn.token;
      const serverInfo = await withBridge(connPath, opts, async (client) => client.init());
      writeJson({
        ok: true,
        vault: conn.vault ?? null,
        vaultPath: conn.vaultPath ?? null,
        url: conn.url,
        connectionPath: conn.path,
        serverInfo,
      });
      return;
    }

    await withBridge(connPath, opts, async (client, conn) => {
      activeSecret = conn.token;

      if (command === "search") {
        const query = rest.join(" ").trim();
        if (!query) throw new CliError("Usage: companion-vault search <query> [--tag T] [--type T] [--project P] [--curation inbox|promoted|rejected] [--limit N]", "BAD_ARG", 1);
        const args = { query };
        if (opts.flags.tag) args.tag = opts.flags.tag;
        if (opts.flags.type) args.type = opts.flags.type;
        if (opts.flags.project) args.project = opts.flags.project;
        if (opts.flags.curation) {
          const curation = opts.flags.curation.trim().toLowerCase();
          if (!VALID_CURATION.has(curation)) {
            throw new CliError("Invalid --curation value: " + opts.flags.curation + " (expected inbox, promoted, or rejected).", "BAD_ARG", 1);
          }
          args.curation_status = curation;
        }
        const limit = parsePosInt(opts.flags.limit, "limit");
        if (limit !== undefined) args.limit = limit;
        printToolResult(await client.rpc("tools/call", { name: "vault_search", arguments: args }, 1), opts, activeSecret);
        return;
      }

      if (command === "related") {
        const notePath = rest[0];
        if (!notePath) throw new CliError("Usage: companion-vault related <path> [--limit N]", "BAD_ARG", 1);
        const args = { path: notePath };
        const limit = parsePosInt(opts.flags.limit, "limit");
        if (limit !== undefined) args.limit = limit;
        printToolResult(await client.rpc("tools/call", { name: "related_notes", arguments: args }, 1), opts, activeSecret);
        return;
      }

      if (command === "read") {
        const notePath = rest[0];
        if (!notePath) throw new CliError("Usage: companion-vault read <path> [--offset N] [--max-chars N]", "BAD_ARG", 1);
        const args = { path: notePath };
        const offset = parsePosInt(opts.flags.offset, "offset");
        if (offset !== undefined) args.offset = offset;
        const maxChars = parsePosInt(opts.flags["max-chars"], "max-chars");
        if (maxChars !== undefined) args.maxChars = maxChars;
        printToolResult(await client.rpc("tools/call", { name: "note_read", arguments: args }, 1), opts, activeSecret);
        return;
      }

      if (command === "list") {
        const args = {};
        if (opts.flags.folder) args.folder = opts.flags.folder;
        const limit = parsePosInt(opts.flags.limit, "limit");
        if (limit !== undefined) args.limit = limit;
        if (opts.flags.cursor) args.cursor = opts.flags.cursor;
        printToolResult(await client.rpc("tools/call", { name: "list_titles", arguments: args }, 1), opts, activeSecret);
        return;
      }

      if (command === "tags") {
        printToolResult(await client.rpc("tools/call", { name: "vault_tags", arguments: {} }, 1), opts, activeSecret);
        return;
      }

      if (command === "active") {
        const answer = await client.rpc("resources/read", { uri: "obsidian://active" }, 1);
        if (answer.error) {
          if (answer.error.code === -32002) {
            writeJson({ ok: false, code: "NO_ACTIVE_NOTE", message: "No active Markdown note in Obsidian." });
            process.exitCode = 2;
            return;
          }
          throw new CliError(redact(answer.error.message || "Active note resource unavailable.", activeSecret), "RPC_ERROR", 1);
        }
        if (opts.json) {
          process.stdout.write(redact(JSON.stringify(answer.result, null, 2), activeSecret) + "\n");
          return;
        }
        const contents = Array.isArray(answer.result?.contents) ? answer.result.contents : [];
        const text = contents.map((c) => c.text || "").join("\n");
        process.stdout.write(redact(text, activeSecret) + "\n");
        return;
      }

      if (command === "curate") {
        const notePath = rest[0];
        const status = (rest[1] || "").trim().toLowerCase();
        if (!notePath || !VALID_CURATION.has(status)) {
          throw new CliError("Usage: companion-vault curate <path> <inbox|promoted|rejected>", "BAD_ARG", 1);
        }
        const answer = await client.rpc("tools/call", {
          name: "update_frontmatter",
          arguments: { path: notePath, fields: { curation_status: status } },
        }, 1);
        const errMsg = answer.error?.message || "";
        const resultErrText = answer.result?.isError && Array.isArray(answer.result.content)
          ? answer.result.content.filter((c) => c && c.type === "text").map((c) => c.text).join("\n")
          : "";
        if (
          answer.error?.code === -32601 ||
          /writes? (?:are |is )?disabled|allow writes/i.test(errMsg) ||
          /writes? (?:are |is )?disabled|allow writes/i.test(resultErrText)
        ) {
          writeJson({
            ok: false,
            code: "WRITES_DISABLED",
            message: "Vault writes are disabled on the Companion MCP bridge. Enable 'Allow writes via MCP' in Obsidian -> Settings -> Companion for Claude -> MCP bridge, then retry.",
          });
          process.exitCode = 2;
          return;
        }
        printToolResult(answer, opts, activeSecret);
        return;
      }

      if (command === "memory") {
        const answer = await client.rpc("resources/read", { uri: "obsidian://memory" }, 1);
        if (answer.error) throw new CliError(redact(answer.error.message || "Memory resource unavailable.", activeSecret), "RPC_ERROR", 1);
        if (opts.json) {
          process.stdout.write(redact(JSON.stringify(answer.result, null, 2), activeSecret) + "\n");
          return;
        }
        const contents = Array.isArray(answer.result?.contents) ? answer.result.contents : [];
        const text = contents.map((c) => c.text || "").join("\n");
        process.stdout.write(redact(text, activeSecret) + "\n");
        return;
      }

      if (command === "research") {
        const project = rest.join(" ").trim();
        if (!project) throw new CliError("Usage: companion-vault research <project>", "BAD_ARG", 1);
        const res = await client.rpc("resources/read", { uri: "obsidian://research/" + encodeURIComponent(project) }, 1);
        if (!res.error && Array.isArray(res.result?.contents)) {
          if (opts.json) {
            process.stdout.write(redact(JSON.stringify(res.result, null, 2), activeSecret) + "\n");
          } else {
            process.stdout.write(redact(res.result.contents.map((c) => c.text || "").join("\n"), activeSecret) + "\n");
          }
          return;
        }
        printToolResult(await client.rpc("tools/call", { name: "research_project_read", arguments: { project } }, 2), opts, activeSecret);
        return;
      }

      throw new CliError("Unknown command: " + command + "\n" + usageText(), "BAD_ARG", 1);
    });
  } catch (err) {
    const cliErr = err instanceof CliError ? err : new CliError(String(err?.message || err), "ERROR", 1);
    const safeMsg = redact(cliErr.message, activeSecret);
    if (cliErr.code === "INVALID_VAULT" || cliErr.code === "NON_LOOPBACK_URL" || cliErr.code === "UNSAFE_LENS") {
      writeJson({ ok: false, code: cliErr.code, connectionPath: connPath, message: safeMsg });
    } else if (command === "status" && cliErr.exitCode === 2) {
      writeJson({ ok: false, code: cliErr.code, connectionPath: connPath, message: safeMsg, setup: SETUP_STEPS });
    } else {
      process.stderr.write(safeMsg + "\n");
    }
    process.exitCode = cliErr.exitCode;
  }
}

void main();
`;
