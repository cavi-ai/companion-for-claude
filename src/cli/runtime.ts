// Desktop-only ports shared by every CLI chat backend. Node comes from window.require so this file loads on mobile without executing.

import type { CliChild } from "./session";
import type { CliAuthStatus, CliBackend, CliProbeRun } from "./backends/types";
import { AGY_PRINT_PREFIX, checkAgyWindowsCommandLine } from "./backends/agy";
import { claudeExecutableCandidates, type DesktopPlatform } from "../integrations/desktop";
import { listClaudeCodeModels, listCodexModels, parseAgyModels, parseOpenCodeModels, type CliModel } from "./modelDiscovery";
import { CLAUDE_MODELS_ARGV } from "./argv";

export interface CliRuntime {
  /** Locates the backend's binary (Claude's install locations, then the login-shell PATH and common install dirs) and its version. */
  find(backend: CliBackend): Promise<{ executable: string; version: string } | null>;
  /** Locates any command on the same PATH and its version. */
  locate?(binary: string): Promise<{ executable: string; version: string } | null>;
  /** Runs the backend's own auth probe against the found executable. */
  probe(backend: CliBackend, executable: string): Promise<CliAuthStatus>;
  /** Optional for hosts that only implement chat; desktop detects the CLI's own model catalog. */
  listModels?(backend: CliBackend, executable: string): Promise<CliModel[]>;
  /** 0600 file in the OS temp dir; removed by removeFile. Never inside the vault. Persistent backends only. */
  writeSystemPromptFile(text: string): Promise<string>;
  /** 0600 JSON file in the OS temp dir for MCP config so bearer tokens never sit on argv; removed by removeFile. */
  writeMcpConfigFile?(json: string): Promise<string>;
  removeFile(path: string): Promise<void>;
  spawn(executable: string, argv: string[], cwd: string, env?: Record<string, string>): CliChild;
}

export function parseAuthStatus(stdout: string): CliAuthStatus {
  try {
    const o = JSON.parse(stdout) as { loggedIn?: unknown; authMethod?: unknown };
    return { loggedIn: o.loggedIn === true, method: typeof o.authMethod === "string" ? o.authMethod : "" };
  } catch (e) {
    console.debug("Claude Companion: CLI auth status JSON parse failed", e);
    return { loggedIn: false, method: "" };
  }
}

const PROBE_TIMEOUT_MS = 5_000;
const MISSING = new Set(["ENOENT", "ENOTDIR", "EACCES", "EPERM"]);

const SHELL_PATH_MARKER = "__CC_PATH__";
const SHELL_PATH_TIMEOUT_MS = 5_000;

/** The PATH a login shell prints between markers; rc files may print anything around it. */
export function parseShellPath(stdout: string): string[] {
  const start = stdout.indexOf(SHELL_PATH_MARKER);
  const end = stdout.indexOf(SHELL_PATH_MARKER, start + SHELL_PATH_MARKER.length);
  if (start < 0 || end < 0) return [];
  return stdout.slice(start + SHELL_PATH_MARKER.length, end).split(":").filter(Boolean);
}

export function parseVersion(stdout: string): string {
  const tokens = stdout.trim().split(/\s+/);
  return tokens.find((t) => /^v?\d+\.\d+/.test(t)) ?? tokens[0] ?? "";
}

export function agyExecutableCandidates(platform: DesktopPlatform, homeDir: string): string[] {
  if (platform === "win32") return ["agy", `${homeDir}\\AppData\\Local\\agy\\bin\\agy.exe`, `${homeDir}\\.local\\bin\\agy.exe`];
  return ["agy", `${homeDir}/.local/bin/agy`, "/opt/homebrew/bin/agy", "/usr/local/bin/agy"];
}

/** GUI-launched apps on macOS get only /usr/bin:/bin:/usr/sbin:/sbin, so the login shell's PATH and common install dirs are searched too. */
export function searchDirs(platform: DesktopPlatform, homeDir: string, shellPath: string[], envPath: string): string[] {
  if (platform === "unsupported") return [];
  const sep = platform === "win32" ? ";" : ":";
  const common = platform === "win32"
    ? [`${homeDir}\\AppData\\Local\\agy\\bin`, `${homeDir}\\.local\\bin`, `${homeDir}\\AppData\\Roaming\\npm`, `${homeDir}\\.bun\\bin`, `${homeDir}\\.opencode\\bin`]
    : ["/opt/homebrew/bin", "/usr/local/bin", `${homeDir}/.local/bin`, `${homeDir}/.bun/bin`, `${homeDir}/.opencode/bin`, `${homeDir}/.npm-global/bin`];
  return [...new Set([...envPath.split(sep), ...shellPath, ...common].filter(Boolean))];
}

/** Claude and Antigravity keep their verified install locations first; every backend then tries each search dir. */
export function executableCandidates(backend: CliBackend, platform: DesktopPlatform, homeDir: string, dirs: string[] = []): string[] {
  const head = backend.id === "claude-cli"
    ? claudeExecutableCandidates(platform, homeDir)
    : backend.id === "agy-cli"
      ? agyExecutableCandidates(platform, homeDir)
      : [backend.binary];
  return [...new Set([...head, ...inSearchDirs(backend.binary, platform, dirs)])];
}

function inSearchDirs(binary: string, platform: DesktopPlatform, dirs: string[]): string[] {
  return dirs.map((d) => (platform === "win32" ? `${d}\\${binary}.exe` : `${d}/${binary}`));
}

export function createNodeCliRuntime(): CliRuntime {
  const nodeRequire = (window as { require: (m: string) => unknown }).require;
  const { execFile, spawn } = nodeRequire("node:child_process") as typeof import("node:child_process");
  const fs = nodeRequire("node:fs/promises") as typeof import("node:fs/promises");
  const os = nodeRequire("node:os") as typeof import("node:os");
  const path = nodeRequire("node:path") as typeof import("node:path");
  const crypto = nodeRequire("node:crypto") as typeof import("node:crypto");
  const proc = nodeRequire("node:process") as typeof import("node:process");
  const platform: DesktopPlatform = proc.platform === "darwin" || proc.platform === "win32" || proc.platform === "linux" ? proc.platform : "unsupported";

  const runVersionCheck = (executable: string, args: string[]): Promise<string> =>
    new Promise((resolve, reject) => {
      execFile(executable, args, { timeout: PROBE_TIMEOUT_MS, windowsHide: true, env: childEnv() }, (error, stdout) => {
        if (error) reject(Object.assign(new Error(error.message), { code: (error as { code?: string }).code }));
        else resolve(stdout);
      });
    });

  /** Never throws: a failed probe (missing binary, nonzero exit) resolves with whatever output came back. */
  const runProbe = (executable: string, args: string[]): Promise<{ stdout: string; stderr: string; code: number }> =>
    new Promise((resolve) => {
      execFile(executable, args, { timeout: PROBE_TIMEOUT_MS, windowsHide: true, env: childEnv() }, (error, stdout, stderr) => {
        if (!error) { resolve({ stdout, stderr, code: 0 }); return; }
        const code = (error as { code?: string | number }).code;
        resolve({ stdout, stderr, code: typeof code === "number" ? code : 1 });
      });
    });

  let shellPath: Promise<string[]> | null = null;
  const loginShellPath = (): Promise<string[]> => {
    if (platform === "win32" || platform === "unsupported") return Promise.resolve([]);
    shellPath ??= new Promise((resolve) => {
      const shell = proc.env.SHELL || "/bin/zsh";
      execFile(shell, ["-ilc", `printf '%s%s%s' '${SHELL_PATH_MARKER}' "$PATH" '${SHELL_PATH_MARKER}'`], { timeout: SHELL_PATH_TIMEOUT_MS }, (error, stdout) => {
        const found = parseShellPath(stdout ?? "");
        if (found.length === 0) {
          console.debug("Claude Companion: login shell PATH lookup failed", error);
          shellPath = null;
        }
        resolve(found);
      });
    });
    return shellPath;
  };
  let dirs: string[] = [];
  /** The version find() last reported for each executable. */
  const versions = new Map<string, string>();
  /** Successful help output per executable, version and command, so an upgraded CLI is read again. */
  const helpOutput = new Map<string, Awaited<ReturnType<typeof runProbe>>>();
  const runHelp = async (executable: string, version: string, argv: string[]): ReturnType<typeof runProbe> => {
    const key = JSON.stringify([executable, version, ...argv]);
    const known = helpOutput.get(key);
    if (known) return known;
    const result = await runProbe(executable, argv);
    if (result.code === 0) helpOutput.set(key, result);
    return result;
  };
  const childEnv = (extra?: Record<string, string>): typeof proc.env => {
    const env = { ...proc.env, ...extra };
    if (dirs.length > 0) {
      const joined = dirs.join(platform === "win32" ? ";" : ":");
      env.PATH = joined;
      if (platform === "win32" && "Path" in env) env.Path = joined;
    }
    return env;
  };

  const readSearchDirs = async (): Promise<string[]> =>
    (dirs = searchDirs(platform, os.homedir(), await loginShellPath(), proc.env.PATH ?? proc.env.Path ?? ""));
  /** The first candidate that reports a version; one that exists and fails ends the search. */
  const firstWorking = async (candidates: string[]): Promise<{ executable: string; version: string } | null> => {
    for (const executable of candidates) {
      try {
        const version = parseVersion(await runVersionCheck(executable, ["--version"]));
        if (version) {
          versions.set(executable, version);
          return { executable, version };
        }
      } catch (cause) {
        const code = (cause as { code?: string }).code;
        if (code && MISSING.has(code)) continue;
        return null;
      }
    }
    return null;
  };

  /** Starts a protocol agent outside the vault, for an exchange that takes no prompt. */
  const protocolSpawn = (backend: CliBackend, executable: string) => (): CliChild =>
    spawn(executable, backend.buildCompletionArgv({ model: "", cwd: os.tmpdir() }), { cwd: os.tmpdir(), stdio: ["pipe", "pipe", "pipe"], windowsHide: true, env: childEnv() }) as unknown as CliChild;

  return {
    async find(backend) {
      if (backend.protocol) {
        // An agent may have no version flag, so its executable is only located; the protocol check reports the version.
        const { binary } = backend;
        // Read for a full path too: the agent starts with this PATH.
        const dirs = await readSearchDirs();
        const candidates = binary === "" ? [] : /[\\/]/.test(binary) ? [binary] : inSearchDirs(binary, platform, dirs);
        for (const candidate of candidates) {
          const executable = path.resolve(candidate);
          if (await fs.access(executable, fs.constants.X_OK).then(() => true, () => false)) return { executable, version: "" };
        }
        return null;
      }
      return firstWorking(executableCandidates(backend, platform, os.homedir(), await readSearchDirs()));
    },
    async locate(binary) {
      return firstWorking([...new Set([binary, ...inSearchDirs(binary, platform, await readSearchDirs())])]);
    },
    async probe(backend, executable) {
      if (backend.protocol) return backend.protocol.probe(protocolSpawn(backend, executable));
      try {
        const version = versions.get(executable) ?? "";
        const run: CliProbeRun = (argv) => (argv.at(-1) === "--help" ? runHelp(executable, version, argv) : runProbe(executable, argv));
        return await backend.probe(run, version);
      } catch (e) {
        console.debug("Claude Companion: CLI auth probe failed", e);
        return { loggedIn: false, method: "" };
      }
    },
    async listModels(backend, executable) {
      if (backend.protocol) return backend.protocol.listModels(protocolSpawn(backend, executable), os.tmpdir());
      const exchange = (argv: readonly string[], cwd?: string) => () => spawn(executable, [...argv], { ...(cwd ? { cwd } : {}), stdio: ["pipe", "pipe", "pipe"], windowsHide: true, env: childEnv() }) as unknown as CliChild;
      if (backend.id === "codex-cli") return listCodexModels(exchange(["app-server"]));
      if (backend.id === "claude-cli") return listClaudeCodeModels(exchange(CLAUDE_MODELS_ARGV, os.tmpdir()));
      if (backend.id === "agy-cli") {
        const first = await runProbe(executable, ["--output-format", "json", "models"]);
        const res = first.code !== 0 && /flags provided but not defined|unknown flag/i.test(`${first.stderr}\n${first.stdout}`)
          ? await runProbe(executable, ["models"])
          : first;
        if (res.code !== 0) throw new Error(res.stderr.trim() || res.stdout.trim() || "Antigravity model discovery failed.");
        return parseAgyModels(res.stdout);
      }
      const stdout = await new Promise<string>((resolve, reject) => {
        execFile(executable, ["models", "--standalone"], { timeout: 15_000, maxBuffer: 1_000_000, windowsHide: true, env: childEnv() }, (error, output) => {
          if (error) reject(new Error(error.message, { cause: error }));
          else resolve(output);
        });
      });
      return parseOpenCodeModels(stdout);
    },
    async writeSystemPromptFile(text) {
      const file = path.join(os.tmpdir(), `claude-companion-${crypto.randomUUID()}.md`);
      await fs.writeFile(file, text, { mode: 0o600 });
      return file;
    },
    async writeMcpConfigFile(json) {
      const file = path.join(os.tmpdir(), `claude-companion-mcp-${crypto.randomUUID()}.json`);
      await fs.writeFile(file, json, { mode: 0o600 });
      return file;
    },
    async removeFile(file) {
      await fs.rm(file, { force: true });
    },
    spawn(executable, argv, cwd, env) {
      if (platform === "win32" && argv.some((argument) => argument.startsWith(AGY_PRINT_PREFIX))) {
        checkAgyWindowsCommandLine(executable, argv);
      }
      return spawn(executable, argv, { cwd, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, env: childEnv(env) }) as unknown as CliChild;
    },
  };
}
