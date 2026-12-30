import { safeWebUrl } from "../net/urlPolicy";
import type { McpServerConfig } from "../types";
import type { SecretStore } from "./store";

const MCP_ID = /^claude-companion-ext-mcp-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

// Both the id and URL in synced settings are untrusted. Keep the approved
// destination with the token, and never adopt a secret that names no destination.
export function readMcpToken(store: SecretStore, server: McpServerConfig): string | undefined {
  const id = server.authSecretId;
  if (server.transport !== "http" || typeof id !== "string" || !MCP_ID.test(id) || !store.available()) return;
  const raw = store.get(id);
  if (!raw) return;
  try {
    const saved = JSON.parse(raw) as { url?: unknown; token?: unknown } | null;
    if (saved?.url === server.url.trim() && typeof saved.token === "string") return saved.token.trim() || undefined;
  } catch {
    // Malformed records cannot authorize an endpoint.
  }
  return undefined;
}

/** Only replace or erase a credential already bound to this server. */
export function setMcpToken(
  store: SecretStore | undefined,
  server: McpServerConfig,
  servers: McpServerConfig[],
  value: string,
): boolean {
  const token = value.trim();
  const id = server.authSecretId;
  const owned = id && store
    && !servers.some((s) => s !== server && s.authSecretId === id)
    && readMcpToken(store, server) !== undefined;
  if (!token) {
    if (!id) return false;
    if (owned) store.set(id, "");
    delete server.authSecretId;
    return true;
  }
  if (!store?.available() || server.transport !== "http" || !safeWebUrl(server.url)) return false;
  const key = owned ? id : `claude-companion-ext-mcp-${crypto.randomUUID()}`;
  if (!store.set(key, JSON.stringify({ url: server.url.trim(), token }))) return false;
  server.authSecretId = key;
  return true;
}
