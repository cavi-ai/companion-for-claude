// Shared zero-dependency JavaScript snippet builders embedded into the standalone
// Node scripts (the desktop extension CJS proxy and the companion-vault ESM CLI).
// Pure module: no Obsidian imports.

import { MCP_NAME_PARAMS, MCP_PROTOCOL_VERSION } from "../mcp/protocol";

/** Platform expression returning Companion's per-user application data directory. */
export function bridgeDataDirExpression(appDir: string): string {
  const quoted = JSON.stringify(appDir);
  return `process.platform === "win32"
  ? path.join(process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), ${quoted})
  : process.platform === "linux"
    ? path.join((process.env.XDG_CONFIG_HOME && process.env.XDG_CONFIG_HOME.trim()) || path.join(os.homedir(), ".config"), ${quoted})
    : path.join(os.homedir(), "Library", "Application Support", ${quoted})`;
}

/** Validates that a connection file URL is plain http:// on loopback with no userinfo. */
export const BRIDGE_LOOPBACK_CHECK_SOURCE = String.raw`function isLoopbackBridgeUrl(raw) {
  if (typeof raw !== "string" || !raw.trim()) return false;
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:") return false;
  const schemeEnd = raw.indexOf("://");
  if (schemeEnd < 0) return false;
  const afterScheme = raw.slice(schemeEnd + 3);
  const authEnd = afterScheme.search(/[/?#]/);
  const authority = authEnd < 0 ? afterScheme : afterScheme.slice(0, authEnd);
  if (authority.includes("@") || parsed.username !== "" || parsed.password !== "") return false;
  const host = parsed.hostname.toLowerCase();
  return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
}`;

/** The headers of one bridge request: credentials, plus the body fields MCP mirrors into headers. */
export const BRIDGE_REQUEST_HEADERS_SOURCE = String.raw`const NAME_PARAMS = ${JSON.stringify(MCP_NAME_PARAMS)};
function headerText(value) {
  const plain = /^[\x21-\x7e]([\x20-\x7e]*[\x21-\x7e])?$/.test(value) && !/^=\?base64\?.*\?=$/.test(value);
  return plain ? value : "=?base64?" + Buffer.from(value, "utf8").toString("base64") + "?=";
}
function requestHeaders(message, token) {
  const headers = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    authorization: "Bearer " + token,
    "mcp-protocol-version": "${MCP_PROTOCOL_VERSION}",
    "mcp-method": message.method,
  };
  const name = message.params && message.params[NAME_PARAMS[message.method]];
  if (typeof name === "string") headers["mcp-name"] = headerText(name);
  return headers;
}`;

/** Parses an HTTP MCP response body (either SSE `data:` frames or plain JSON). */
export const BRIDGE_PARSE_MESSAGES_SOURCE = String.raw`async function parseMessages(response) {
  const text = await response.text();
  const bodies = (response.headers.get("content-type") || "").includes("text/event-stream")
    ? text.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim())
    : [text];
  const messages = [];
  for (const body of bodies) {
    if (!body.trim()) continue;
    try { messages.push(JSON.parse(body)); } catch { /* not JSON-RPC */ }
  }
  return messages;
}`;

/** Opens Obsidian on the target vault using the platform URL opener without blocking foreground focus on macOS. */
export const BRIDGE_LAUNCH_OBSIDIAN_SOURCE = String.raw`function launchObsidian(vaultName) {
  const vault = typeof vaultName === "string" ? vaultName : "";
  const uri = "obsidian://open" + (vault ? "?vault=" + encodeURIComponent(vault) : "");
  return new Promise((resolve) => {
    let child;
    try {
      child = process.platform === "win32"
        ? spawn("cmd.exe", ["/d", "/s", "/c", 'start "" "' + uri + '"'], { stdio: "ignore", windowsHide: true, windowsVerbatimArguments: true })
        : process.platform === "linux"
          ? spawn("xdg-open", [uri], { stdio: "ignore" })
          : spawn("open", ["-g", uri], { stdio: "ignore" });
    } catch { resolve(false); return; }
    child.on("error", () => resolve(false));
    child.on("close", (code) => resolve(code === 0));
  });
}`;
