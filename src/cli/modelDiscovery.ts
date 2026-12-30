import type { CliChild } from "./session";

export interface CliModel { id: string; label: string }

export function parseAgyModels(stdout: string): CliModel[] {
  const ansi = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");
  const clean = stdout.replace(ansi, "").trim();
  if (!clean) return [];
  const seen = new Map<string, CliModel>();
  const add = (idRaw: unknown, labelRaw?: unknown): void => {
    const id = typeof idRaw === "string" ? idRaw.trim() : "";
    if (!id || /^fetching available models/i.test(id)) return;
    const label = typeof labelRaw === "string" && labelRaw.trim() ? labelRaw.trim() : id;
    if (!seen.has(id)) seen.set(id, { id, label });
  };
  try {
    const parsed = JSON.parse(clean) as Record<string, unknown>;
    const cmd = parsed.command && typeof parsed.command === "object" ? (parsed.command as Record<string, unknown>) : parsed;
    const data = cmd.data && typeof cmd.data === "object" ? (cmd.data as Record<string, unknown>) : cmd;
    const list = Array.isArray(data.models) ? data.models : Array.isArray(parsed.models) ? parsed.models : Array.isArray(parsed) ? parsed : null;
    if (list) {
      for (const item of list) {
        if (typeof item === "string") add(item, item);
        else if (item && typeof item === "object") {
          const rec = item as Record<string, unknown>;
          add(rec.id ?? rec.model ?? rec.name, rec.label ?? rec.displayName ?? rec.display_name ?? rec.name);
        }
      }
      return [...seen.values()];
    }
  } catch {
    // Fall through to line/TSV parsing.
  }
  for (const rawLine of clean.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^fetching available models/i.test(line) || /^(?:id|model)(?:\s+|\t)/i.test(line) || /^[-=\s]+$/.test(line)) continue;
    const tabParts = line.split("\t").map((s) => s.trim()).filter(Boolean);
    if (tabParts.length >= 2) {
      add(tabParts[0], tabParts[1]);
      continue;
    }
    const spaceMatch = /^([a-z0-9._/-]+)(?:\s{2,}(.+))?$/i.exec(line);
    if (spaceMatch) add(spaceMatch[1], spaceMatch[2] ?? spaceMatch[1]);
  }
  return [...seen.values()];
}

export function parseOpenCodeModels(stdout: string): CliModel[] {
  const ansi = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");
  const ids = stdout.replace(ansi, "").split(/\r?\n/).map((line) => line.trim()).filter((line) => /^[^\s/]+\/[^\s]+$/.test(line));
  return [...new Set(ids)].map((id) => ({ id, label: id }));
}

interface Exchange {
  send(message: unknown): void;
  finish(models: CliModel[]): void;
}

/** Runs one read-only JSON-lines exchange over a child process and always stops the process. */
function exchangeModels(
  label: string,
  spawn: () => CliChild,
  start: (exchange: Exchange) => void,
  receive: (message: Record<string, unknown>, exchange: Exchange) => void,
): Promise<CliModel[]> {
  return new Promise((resolve, reject) => {
    const child = spawn();
    let buffer = "";
    let settled = false;
    let exited = false;
    let killTimer: number | undefined;
    const timer = window.setTimeout(() => fail(new Error(`${label} model discovery timed out.`)), 10_000);
    const settle = (): boolean => {
      if (settled) return false;
      settled = true;
      window.clearTimeout(timer);
      if (!exited) {
        killTimer = window.setTimeout(() => { if (!exited) child.kill("SIGKILL"); }, 2_000);
        child.kill("SIGTERM");
      }
      return true;
    };
    const fail = (error: unknown): void => { if (settle()) reject(error instanceof Error ? error : new Error(String(error))); };
    const exchange: Exchange = {
      finish: (models) => { if (settle()) resolve(models); },
      send: (message) => {
        if (settled) return;
        try {
          child.stdin.write(`${JSON.stringify(message)}\n`, (error) => { if (error) fail(error); });
        } catch (error) { fail(error); }
      },
    };
    child.on("exit", () => {
      exited = true;
      if (killTimer !== undefined) window.clearTimeout(killTimer);
      fail(new Error(`${label} exited before returning its models.`));
    });
    child.on("error", fail);
    child.stdin.on?.("error", fail);
    child.stderr.on("data", () => {}); // Drain startup diagnostics without exposing credentials.
    child.stdout.on("data", (chunk) => {
      if (settled) return;
      buffer += String(chunk);
      if (buffer.length > 1_000_000) { fail(new Error(`${label} model response is too large.`)); return; }
      let newline: number;
      while (!settled && (newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        try { receive(JSON.parse(line) as Record<string, unknown>, exchange); } catch (error) { fail(error); }
      }
    });
    start(exchange);
  });
}

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

/** Read-only app-server handshake and paginated catalog. Never creates a thread or turn. */
export function listCodexModels(spawn: () => CliChild): Promise<CliModel[]> {
  const models = new Map<string, CliModel>();
  const cursors = new Set<string>();
  let requestId = 0;
  const list = (exchange: Exchange, cursor?: string): void => {
    exchange.send({ id: ++requestId, method: "model/list", params: { limit: 100, includeHidden: false, ...(cursor ? { cursor } : {}) } });
  };
  return exchangeModels(
    "Codex",
    spawn,
    (exchange) => exchange.send({ id: 0, method: "initialize", params: { clientInfo: { name: "claude_companion", title: "Claude Companion", version: "1" } } }),
    (raw, exchange) => {
      const message = raw as { id?: number; error?: { message?: string }; result?: { data?: Record<string, unknown>[]; nextCursor?: string | null } };
      if (message.id !== requestId) return;
      if (message.error) throw new Error(message.error.message ?? "Codex model discovery failed.");
      if (requestId === 0) { exchange.send({ method: "initialized", params: {} }); list(exchange); return; }
      if (!Array.isArray(message.result?.data)) throw new Error("Codex returned an invalid model list.");
      for (const model of message.result.data) {
        if (!model || model.hidden === true) continue;
        const id = text(model.model) || text(model.id);
        if (id && !models.has(id)) models.set(id, { id, label: typeof model.displayName === "string" ? model.displayName : id });
      }
      const cursor = message.result.nextCursor;
      if (!cursor) { exchange.finish([...models.values()]); return; }
      if (cursors.has(cursor)) throw new Error("Codex repeated a model-list cursor.");
      cursors.add(cursor);
      list(exchange, cursor);
    },
  );
}

/** Claude Code's reported models: full ids where it resolves an alias, except a variant such as `[1m]`, which only its own value selects. */
export function parseClaudeCodeModels(raw: unknown): CliModel[] {
  if (!Array.isArray(raw)) return [];
  const models = new Map<string, CliModel & { byDefault: boolean }>();
  for (const entry of raw as unknown[]) {
    if (typeof entry !== "object" || entry === null) continue;
    const { value, resolvedModel, displayName } = entry as Record<string, unknown>;
    const alias = text(value);
    const id = alias.endsWith("]") ? alias : text(resolvedModel) || alias;
    // The "default" entry repeats a model that is also listed under its own name; the name wins.
    if (id && models.get(id)?.byDefault !== false) models.set(id, { id, label: text(displayName) || id, byDefault: alias === "default" });
  }
  return [...models.values()].map(({ id, label }) => ({ id, label }));
}

/** The stream-json initialize handshake. It reports the account's models without starting a turn. */
export function listClaudeCodeModels(spawn: () => CliChild): Promise<CliModel[]> {
  const requestId = "models";
  return exchangeModels(
    "Claude Code",
    spawn,
    (exchange) => exchange.send({ type: "control_request", request_id: requestId, request: { subtype: "initialize", hooks: null } }),
    (message, exchange) => {
      if (message.type !== "control_response") return;
      const response = message.response as { subtype?: unknown; request_id?: unknown; error?: unknown; response?: { models?: unknown } } | undefined;
      if (response?.request_id !== requestId) return;
      if (response.subtype !== "success") throw new Error(text(response.error) || "Claude Code model discovery failed.");
      exchange.finish(parseClaudeCodeModels(response.response?.models));
    },
  );
}
