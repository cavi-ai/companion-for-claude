// The Claude Desktop extension (.mcpb) for Companion's vault bridge: a manifest
// plus a dependency-free stdio proxy that Claude Desktop runs on its built-in
// Node. The proxy reads the bridge address and token from a user-only
// connection file Companion writes outside the vault, so installing asks for
// nothing and a changed token or port is picked up without reinstalling. It
// answers MCP discovery itself, so Claude Desktop keeps it connected while
// Obsidian is closed, and opens Obsidian when a vault tool is called. Pure.

import { strToU8, zipSync } from "fflate";
import { REPOSITORY_URL } from "../project";
import { MCP_META, MCP_PROTOCOL_VERSION, RPC } from "../mcp/protocol";
import { isRecord } from "../records";
import { COMPANION_APP_DIR, companionDataDir } from "./bridgePaths";
import {
  BRIDGE_LAUNCH_OBSIDIAN_SOURCE,
  BRIDGE_LOOPBACK_CHECK_SOURCE,
  BRIDGE_PARSE_MESSAGES_SOURCE,
  BRIDGE_REQUEST_HEADERS_SOURCE,
  bridgeDataDirExpression,
} from "./bridgeClientSource";
import type { DesktopPlatform } from "./desktop";

/** Bundle file name; no spaces so every platform's opener takes it as one argument. */
export const EXTENSION_FILE_NAME = "companion-obsidian-vault.mcpb";
export const EXTENSION_NAME = "companion-obsidian-vault";
/** Version of the proxy and manifest; raise it when either changes so Claude Desktop offers the update. */
export const EXTENSION_VERSION = "1.3.0";
const CONNECTION_FILE = "bridge.json";
/** The last tool list the bridge served, kept beside the connection file for starts while Obsidian is closed. */
const TOOLS_FILE = "tools.json";

/** The vault a connection file belongs to: its name opens it, its path identifies it. */
export interface ConnectionVault {
  name: string;
  path: string;
}

/** Where Companion writes the connection file the extension reads; the proxy derives the same path. */
export function connectionFilePath(platform: DesktopPlatform, homeDir: string, env: Record<string, string | undefined>): string {
  const dir = companionDataDir(platform, homeDir, env);
  return platform === "win32" ? `${dir}\\${CONNECTION_FILE}` : `${dir}/${CONNECTION_FILE}`;
}

/** Where Companion writes the connector script (PROXY_SOURCE) that agent CLIs run as `node <path>`, beside the connection file. */
export function connectorScriptPath(platform: DesktopPlatform, homeDir: string, env: Record<string, string | undefined>): string {
  const connection = connectionFilePath(platform, homeDir, env);
  const separator = platform === "win32" ? "\\" : "/";
  return `${connection.slice(0, connection.length - CONNECTION_FILE.length)}server${separator}index.js`;
}

/** FNV-1a over the UTF-16 code units, as 8 hex digits: a stable folder key for a vault path. */
function pathKey(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

/**
 * The connection file one vault's agent CLIs read, passed to the connector as
 * its argument: `vaults/<name>-<key>/bridge.json` beside the shared file, so
 * each vault's registration reaches that vault's bridge and no other.
 */
export function vaultConnectionFilePath(platform: DesktopPlatform, homeDir: string, env: Record<string, string | undefined>, vault: ConnectionVault): string {
  const connection = connectionFilePath(platform, homeDir, env);
  const separator = platform === "win32" ? "\\" : "/";
  const name = vault.name.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[-.]+|-+$/g, "").slice(0, 40) || "vault";
  return `${connection.slice(0, connection.length - CONNECTION_FILE.length)}vaults${separator}${name}-${pathKey(vault.path)}${separator}${CONNECTION_FILE}`;
}

/** The connection file's body: the bridge's MCP endpoint, its bearer token, and the vault that serves it. */
export function connectionFileBody(url: string, token: string, vault?: ConnectionVault): string {
  const body = vault ? { url, token, vault: vault.name, vaultPath: vault.path } : { url, token };
  return `${JSON.stringify(body, null, 2)}\n`;
}

/**
 * The connection file when it names this vault, else null: missing, unreadable,
 * another vault's, or one that names no vault. Only a Connect action claims a
 * file for a vault.
 */
function ownedConnection(source: string | null, vault: ConnectionVault): Record<string, unknown> | null {
  if (!source?.trim()) return null;
  let current: unknown;
  try {
    current = JSON.parse(source) as unknown;
  } catch {
    return null;
  }
  return isRecord(current) && current.vaultPath === vault.path ? current : null;
}

/** Whether the connection file belongs to this vault. */
export function connectionOwnedBy(source: string | null, vault: ConnectionVault): boolean {
  return ownedConnection(source, vault) !== null;
}

/**
 * The connection file brought up to date with this vault's running bridge, or
 * null when it needs no write: it is not this vault's, or it already holds this
 * address and token.
 */
export function refreshedConnectionBody(source: string | null, url: string, token: string, vault: ConnectionVault): string | null {
  const current = ownedConnection(source, vault);
  if (!current) return null;
  if (current.url === url && current.token === token && current.vault === vault.name) return null;
  return connectionFileBody(url, token, vault);
}

/** MCP over stdio to Companion's loopback HTTP bridge. Runs under plain `node`; uses only built-ins. */
export const PROXY_SOURCE = String.raw`"use strict";
// Companion for Claude: MCP over stdio to Companion's vault bridge in Obsidian. Discovery is answered here, so the
// server stays connected while Obsidian is closed; calling a vault tool opens Obsidian and waits for its bridge.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const readline = require("node:readline");
const { spawn } = require("node:child_process");
const { setTimeout: delay } = require("node:timers/promises");
const FOLDER = ${bridgeDataDirExpression(COMPANION_APP_DIR)};
// An agent CLI registered for one vault passes that vault's connection file; Claude Desktop passes none.
const CONNECTION_FILE = process.argv[2] ? path.resolve(process.argv[2]) : path.join(FOLDER, "${CONNECTION_FILE}");
const TOOLS_FILE = path.join(path.dirname(CONNECTION_FILE), "${TOOLS_FILE}");
const VERSION = "${MCP_PROTOCOL_VERSION}";
const META = ${JSON.stringify(MCP_META)};
const SERVER_INFO = { name: "obsidian-vault", version: "${EXTENSION_VERSION}" };
const CONNECT_HINT = "In Obsidian, open Companion's Desktop integrations and click Connect Claude Desktop.";
const LAUNCH_WAIT_MS = 30000;
const RETRY_MS = 500;
class Unavailable extends Error {
  constructor(message, reason) { super(message); this.reason = reason; }
}
let connection = null;
let connectionInvalidReason = null;
let launching = null;
let servedFromCache = false;
// Ids of the open subscriptions/listen requests that asked for tool list changes.
const toolListeners = new Set();
const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; } };
const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
${BRIDGE_LOOPBACK_CHECK_SOURCE}
function readConnection() {
  const value = readJson(CONNECTION_FILE);
  const hasFields = value && typeof value.url === "string" && typeof value.token === "string" && value.url && value.token;
  if (hasFields && !isLoopbackBridgeUrl(value.url)) {
    connectionInvalidReason = "non-loopback";
    connection = null;
    return null;
  }
  connectionInvalidReason = null;
  connection = hasFields ? value : null;
  return connection;
}
// Cancellation stops pending retries and suppresses replies to cancelled requests.
const inFlight = new Map();
const out = (message) => {
  if (inFlight.get(message.id)?.signal.aborted) return;
  process.stdout.write(JSON.stringify(message) + "\n");
};
const reply = (id, result) => out({ jsonrpc: "2.0", id, result: { resultType: "complete", ...result, _meta: { [META.serverInfo]: SERVER_INFO } } });
const fail = (id, code, message, data) => out({ jsonrpc: "2.0", id, error: { code, message, data } });
const UNCACHED = { ttlMs: 0, cacheScope: "private" };
function saveTools(tools) {
  try {
    fs.mkdirSync(path.dirname(TOOLS_FILE), { recursive: true });
    const temporary = TOOLS_FILE + ".tmp-" + process.pid;
    fs.writeFileSync(temporary, JSON.stringify(tools), { mode: 0o600 });
    fs.renameSync(temporary, TOOLS_FILE);
  } catch { /* the list is only kept for starts while Obsidian is closed */ }
}
async function post(message) {
  if (!connection && !readConnection()) {
    if (connectionInvalidReason === "non-loopback") {
      throw new Unavailable("Refused non-loopback bridge URL in connection file.", "config");
    }
    throw new Unavailable("Companion's connection file is missing. " + CONNECT_HINT, "missing");
  }
  let response;
  try {
    response = await fetch(connection.url, { method: "POST", headers: requestHeaders(message, connection.token), body: JSON.stringify(message) });
  } catch {
    throw new Unavailable("Obsidian is closed or Companion's vault bridge is off (" + connection.url + "). Open Obsidian with Companion's vault bridge turned on.", "closed");
  }
  if (response.status === 401) {
    await response.text();
    throw new Unavailable("Companion's vault bridge rejected the token. " + CONNECT_HINT, "token");
  }
  return response;
}
${BRIDGE_REQUEST_HEADERS_SOURCE}
${BRIDGE_PARSE_MESSAGES_SOURCE}
function notifyToolListeners() {
  for (const id of toolListeners) out({ jsonrpc: "2.0", method: "notifications/tools/list_changed", params: { _meta: { [META.subscriptionId]: id } } });
}
async function request(message, signal) {
  signal.throwIfAborted();
  const response = await post(message);
  const messages = await parseMessages(response);
  signal.throwIfAborted();
  const answer = messages.find((m) => m && m.id === message.id);
  if (!answer) {
    throw new Unavailable(response.ok ? "Companion's vault bridge sent no answer." : "Companion's vault bridge answered HTTP " + response.status + ".", "http");
  }
  // The client was given the saved tool list; have it ask the running bridge again.
  if (servedFromCache) {
    servedFromCache = false;
    if (message.method !== "tools/list") notifyToolListeners();
  }
  return answer;
}
async function attempt(message, signal) {
  try {
    return await request(message, signal);
  } catch (error) {
    signal.throwIfAborted();
    if (!(error instanceof Unavailable)) throw error;
    // The port or token may have changed since the connection file was read.
    const before = connection ? connection.url + " " + connection.token : null;
    readConnection();
    if (!connection || connection.url + " " + connection.token === before) throw error;
    return request(message, signal);
  }
}
${BRIDGE_LAUNCH_OBSIDIAN_SOURCE}
async function reachBridge(message, signal) {
  try {
    return await attempt(message, signal);
  } catch (error) {
    signal.throwIfAborted();
    if (!(error instanceof Unavailable) || error.reason !== "closed") throw error;
    launching = launching || launchObsidian(connection && connection.vault).finally(() => { launching = null; });
    if (!(await launching)) throw new Unavailable("Obsidian could not be opened. Open Obsidian with Companion's vault bridge turned on.", "closed");
    const deadline = Date.now() + LAUNCH_WAIT_MS;
    let last = error;
    while (Date.now() < deadline) {
      await delay(RETRY_MS, undefined, { signal });
      readConnection();
      try { return await request(message, signal); } catch (next) {
        if (!(next instanceof Unavailable)) throw next;
        last = next;
      }
    }
    throw last;
  }
}
const EMPTY = { "prompts/list": { prompts: [] }, "resources/list": { resources: [] }, "resources/templates/list": { resourceTemplates: [] } };
/** Answers a request that is not at the served revision and returns true; false when it may be handled. */
function refused({ id, method, params }) {
  const meta = isRecord(params) && isRecord(params._meta) ? params._meta : {};
  const declared = meta[META.protocolVersion];
  // An initialize request names its version in params instead of _meta.
  const requested = declared === undefined && method === "initialize" ? params && params.protocolVersion : declared;
  if (typeof requested === "string" && requested !== VERSION) {
    fail(id, ${RPC.UNSUPPORTED_PROTOCOL_VERSION}, "Unsupported protocol version", { supported: [VERSION], requested });
  } else if (method === "initialize") {
    fail(id, ${RPC.METHOD_NOT_FOUND}, "Method not found: initialize. This server supports protocol version " + VERSION + ".");
  } else if (typeof declared !== "string" || !isRecord(meta[META.clientCapabilities])) {
    fail(id, ${RPC.INVALID_PARAMS}, "_meta requires '" + META.protocolVersion + "' and '" + META.clientCapabilities + "'");
  } else return false;
  return true;
}
async function handle(message, signal) {
  const { id, method } = message;
  if (refused(message)) return;
  if (method === "server/discover") {
    return reply(id, {
      supportedVersions: [VERSION],
      capabilities: { tools: { listChanged: true }, resources: { subscribe: false, listChanged: false }, prompts: { listChanged: false } },
      ...UNCACHED,
    });
  }
  if (method === "subscriptions/listen") {
    const wanted = message.params.notifications || {};
    const notifications = wanted.toolsListChanged === true ? { toolsListChanged: true } : {};
    out({ jsonrpc: "2.0", method: "notifications/subscriptions/acknowledged", params: { _meta: { [META.subscriptionId]: id }, notifications } });
    if (notifications.toolsListChanged) toolListeners.add(id);
    return;
  }
  if (method === "tools/list") {
    try {
      const answer = await attempt(message, signal);
      if (answer.result && Array.isArray(answer.result.tools)) saveTools(answer.result.tools);
      return out(answer);
    } catch (error) {
      if (!(error instanceof Unavailable)) throw error;
      const saved = readJson(TOOLS_FILE);
      servedFromCache = true;
      return reply(id, { tools: Array.isArray(saved) ? saved : [], ...UNCACHED });
    }
  }
  if (method === "tools/call") {
    try {
      return out(await reachBridge(message, signal));
    } catch (error) {
      if (!(error instanceof Unavailable)) throw error;
      return reply(id, { content: [{ type: "text", text: error.message }], isError: true });
    }
  }
  try {
    return out(await attempt(message, signal));
  } catch (error) {
    if (!(error instanceof Unavailable)) throw error;
    return EMPTY[method] ? reply(id, { ...EMPTY[method], ...UNCACHED }) : fail(id, ${RPC.INTERNAL_ERROR}, error.message);
  }
}
const pending = new Set();
const input = readline.createInterface({ input: process.stdin });
input.on("line", (line) => {
  if (!line.trim()) return;
  let message;
  try { message = JSON.parse(line); } catch { return fail(undefined, ${RPC.PARSE_ERROR}, "Parse error"); }
  if (!isRecord(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string" || message.method.length === 0) {
    return fail(undefined, ${RPC.INVALID_REQUEST}, "Invalid request");
  }
  const { id, method } = message;
  if (id === undefined) {
    if (method === "notifications/cancelled") {
      const target = message.params?.requestId;
      inFlight.get(target)?.abort();
      toolListeners.delete(target);
    }
    return;
  }
  if ((typeof id !== "string" && typeof id !== "number") || inFlight.has(id)) {
    return fail(undefined, ${RPC.INVALID_REQUEST}, "Invalid request id");
  }
  const controller = new AbortController();
  inFlight.set(id, controller);
  const task = handle(message, controller.signal).catch((error) => {
    if (!controller.signal.aborted) fail(id, ${RPC.INTERNAL_ERROR}, String((error && error.message) || error));
  });
  pending.add(task);
  task.finally(() => { pending.delete(task); inFlight.delete(id); });
});
input.on("close", () => { Promise.allSettled([...pending]).then(() => process.exit(0)); });
`;

/** The MCPB manifest (spec 0.3) for the proxy. It has no settings: the connection file carries them. */
export function extensionManifest(version: string): Record<string, unknown> {
  return {
    manifest_version: "0.3",
    name: EXTENSION_NAME,
    display_name: "Obsidian vault (Companion for Claude)",
    version,
    description: "Your Obsidian vault in Claude Desktop through Companion for Claude's vault bridge. Calling a vault tool opens Obsidian when it is closed.",
    author: { name: "Companion for Claude", url: REPOSITORY_URL },
    server: {
      type: "node",
      entry_point: "server/index.js",
      mcp_config: { command: "node", args: ["${__dirname}/server/index.js"] },
    },
    tools_generated: true,
    prompts_generated: true,
    compatibility: { platforms: ["darwin", "win32"], runtimes: { node: ">=18.0.0" } },
  };
}

/** The .mcpb bundle: a zip with manifest.json and server/index.js at its root. */
export function buildExtensionBundle(version: string, mtime = new Date("2026-01-01T00:00:00Z")): Uint8Array {
  return zipSync({
    "manifest.json": strToU8(`${JSON.stringify(extensionManifest(version), null, 2)}\n`),
    "server/index.js": strToU8(PROXY_SOURCE),
  }, { level: 6, mtime });
}
