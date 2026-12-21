// Global on-demand SKILL.md template for cross-project vault recall across
// supported agent harnesses. Pure module, no Obsidian imports.

import type { DesktopPlatform } from "./desktop";

export const GLOBAL_SKILL_HOSTS = [
  { id: "antigravity", label: "Antigravity", segments: [".gemini", "config", "skills", "companion-vault", "SKILL.md"] },
  { id: "claude", label: "Claude Code", segments: [".claude", "skills", "companion-vault", "SKILL.md"] },
  { id: "codex", label: "Codex", segments: [".codex", "skills", "companion-vault", "SKILL.md"] },
  { id: "gemini", label: "Gemini CLI", segments: [".gemini", "skills", "companion-vault", "SKILL.md"] },
  { id: "opencode", label: "OpenCode", segments: [".config", "opencode", "skills", "companion-vault", "SKILL.md"] },
  { id: "agentskills", label: "AgentSkills", segments: [".agents", "skills", "companion-vault", "SKILL.md"] },
] as const;

export type GlobalSkillHostId = (typeof GLOBAL_SKILL_HOSTS)[number]["id"];

/** Resolve the user-global SKILL.md path for one harness on the current platform. */
export function globalSkillPath(hostId: GlobalSkillHostId, platform: DesktopPlatform, homeDir: string): string {
  const host = GLOBAL_SKILL_HOSTS.find((candidate) => candidate.id === hostId);
  if (!host) throw new Error(`Unknown global skill host: ${String(hostId)}`);
  const sep = platform === "win32" ? "\\" : "/";
  const base = homeDir.replace(/[\\/]+$/, "");
  return [base, ...host.segments].join(sep);
}

/** Build the compact, progressive-disclosure SKILL.md pointing at `cliPath`. */
export function buildCompanionVaultSkillMd(cliPath: string): string {
  return [
    "---",
    "name: companion-vault",
    "description: Recall notes, research, and project memory from Obsidian on demand via the companion-vault CLI. Run status first and guide setup when unconfigured. Supports triaging clipped inbox notes into promoted or rejected.",
    "---",
    "",
    "# Companion Vault Recall",
    "",
    "Query the user's Obsidian vault on demand without loading permanent MCP tool schemas.",
    "",
    "## 1. Check bridge status first",
    "",
    "```bash",
    `node "${cliPath}" status --no-launch`,
    "```",
    "",
    "## 2. Interactive setup when status exits `2`",
    "",
    "If `status` exits `2` (`MISSING_BRIDGE`, `UNREACHABLE`, or `UNAUTHORIZED`), act as a setup wizard:",
    "1. Tell the user what the JSON `code` and `message` reported.",
    "2. Guide them to **Obsidian → Settings → Companion for Claude → Desktop integrations**, enable the MCP bridge, and install/connect the vault skill or desktop integration.",
    "3. Never ask the user to paste or reveal bearer tokens.",
    "4. Re-run `status --no-launch` after they confirm.",
    "",
    "## 3. Targeted recall commands",
    "",
    "Run only what the current task needs; pass `--vault <name>` to pick a specific vault, or `--json` for structured output:",
    "",
    "```bash",
    `node "${cliPath}" vaults`,
    `node "${cliPath}" search "<query>" [--tag T] [--type T] [--project P] [--curation inbox|promoted|rejected] [--limit N]`,
    `node "${cliPath}" related "<path>" [--limit N]`,
    `node "${cliPath}" read "<path>" [--offset N] [--max-chars N]`,
    `node "${cliPath}" list [--folder F] [--limit N] [--cursor C]`,
    `node "${cliPath}" tags`,
    `node "${cliPath}" active`,
    `node "${cliPath}" memory`,
    `node "${cliPath}" research "<project>"`,
    `node "${cliPath}" curate "<path>" <inbox|promoted|rejected>`,
    "```",
    "",
    "Optional repo-local `.vault-lens.json` defaults (`vault`, `tag`, `type`, `project`, `curation`, `limit`; never credentials) apply automatically unless `--no-lens` is passed.",
    "",
    "## 4. Domain curation",
    "",
    "When curating clipped sources for this repo or topic:",
    `1. Run \`node "${cliPath}" search "<topic>" --curation inbox --limit 20\`.`,
    "2. Read promising candidates with `read \"<path>\" --max-chars 2000`.",
    `3. Evaluate relevance against the repository's goals and run \`node "${cliPath}" curate "<path>" promoted\` or \`node "${cliPath}" curate "<path>" rejected\` (requires **Allow writes via MCP** in Obsidian Settings).`,
    "",
  ].join("\n");
}
