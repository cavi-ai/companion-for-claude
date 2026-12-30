// Read-only mcpeval verification harness against the real McpHttpServer + VaultTools.
// Never enables writes or passes --allow-mutation; bearer tokens travel strictly via env var.

import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { App, parseYaml } from "obsidian";
import { McpHttpServer } from "../../src/mcp/server";
import { VaultTools, type VaultToolsProfile } from "../../src/mcp/vaultTools";
import { OntologyRegistry } from "../../src/ontology/registry";
import { SEED_TYPES, schemaNoteContent } from "../../src/ontology/seed";

const PLUGIN_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const MCPEVAL = join(PLUGIN_ROOT, "node_modules", ".bin", "mcpeval");
const MANIFEST = join(PLUGIN_ROOT, "mcp-eval.manifest.json");
const ARGUMENTS = join(PLUGIN_ROOT, "e2e", "mcp-eval.arguments.json");
const TOKEN = "mcpeval-test-bearer-token-0123456789abcdef";
const LOCAL_BEARER_READINESS = 98;

interface ProbeReport {
  passed: boolean;
  gate: { passed: number; total: number };
  cases: Array<{ id: string; probe: string; passed: boolean; reason?: string | null }>;
  readiness: {
    score: number;
    standard: string;
    surface: { tools: number; read_only: number; exercised: number; writers: number };
    areas: Array<{
      name: string;
      score: number;
      measurements: Record<string, unknown>;
      checks: Array<{ id: string; tool: string | null; reason: string }>;
    }>;
  };
}

function runMcpeval(
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(MCPEVAL, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });
}

function parseSemver(versionOutput: string): [number, number, number] {
  const match = /\b(\d+)\.(\d+)\.(\d+)\b/.exec(versionOutput);
  if (!match) throw new Error(`Unable to parse mcpeval version from "${versionOutput.trim()}"`);
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function isAtLeast(actual: [number, number, number], minimum: [number, number, number]): boolean {
  for (let i = 0; i < 3; i += 1) {
    if (actual[i] !== minimum[i]) return actual[i] > minimum[i];
  }
  return true;
}

function seedApp(): App {
  const app = new App();
  app.vault.seed(
    "Notes/Pelican.md",
    "---\ntags: [birds]\ncuration_status: promoted\n---\n# Pelican\nPelicans fish in groups. See [[Notes/Heron]].",
    {
      tags: ["birds"],
      frontmatter: { tags: ["birds"], curation_status: "promoted" },
    },
  );
  app.vault.seed(
    "Notes/Heron.md",
    "---\ntags: [birds]\ncuration_status: inbox\n---\n# Heron\nHerons hunt alone.",
    {
      tags: ["birds"],
      frontmatter: { tags: ["birds"], curation_status: "inbox" },
    },
  );
  app.vault.seed(
    "Research/Alpha/Project.md",
    '---\ntitle: "Continuity research"\ntype: "research-project"\nproject: "[[Research/Alpha/Project.md]]"\nquestion: "How does evidence retain continuity?"\nstage: write\nstatus: active\n---\n# Continuity research',
    {
      frontmatter: {
        title: "Continuity research",
        type: "research-project",
        project: "[[Research/Alpha/Project.md]]",
        question: "How does evidence retain continuity?",
        stage: "write",
        status: "active",
      },
    },
  );
  return app;
}

const ONTOLOGY_FOLDER = "Ontology";

async function startServer(profile: VaultToolsProfile): Promise<{ server: McpHttpServer; url: string }> {
  const app = seedApp();
  const registry = new OntologyRegistry({
    listSchemaNotes: async () =>
      SEED_TYPES.map((def) => ({
        path: `${ONTOLOGY_FOLDER}/${def.name}.md`,
        frontmatter: { ontology: "type", type_name: def.name, version: def.version },
        body: schemaNoteContent(def),
      })),
    parseYaml,
  });
  await registry.load();
  const tools = new VaultTools(app as never, {
    allowWrites: false,
    defaultFolder: "Claude",
    profile,
    ontology: () => registry,
    ontologyFolder: () => ONTOLOGY_FOLDER,
    related: async (path) => (path === "Notes/Pelican.md" ? [{ path: "Notes/Heron.md", score: 0.91 }] : []),
  });
  const server = new McpHttpServer(
    {
      port: 0,
      token: TOKEN,
      serverInfo: { name: "claude-companion", version: "0.52.0" },
    },
    tools,
  );
  await server.start();
  const addr = server.address();
  if (!addr) throw new Error("McpHttpServer did not bind");
  return { server, url: `http://127.0.0.1:${addr.port}/mcp` };
}

function catalogTokens(report: ProbeReport): number {
  const contextArea = report.readiness.areas.find((area) => area.name === "context");
  const tokens = contextArea?.measurements.catalog_tokens;
  if (typeof tokens !== "number") throw new Error("mcpeval report missing context.catalog_tokens");
  return tokens;
}

describe("mcpeval read-only bridge verification", () => {
  let mcpevalHome = "";
  let fullServer: McpHttpServer;
  let fullUrl = "";
  let liteServer: McpHttpServer;
  let liteUrl = "";

  beforeAll(async () => {
    mcpevalHome = await mkdtemp(join(tmpdir(), "companion-mcpeval-"));
    const full = await startServer("full");
    fullServer = full.server;
    fullUrl = full.url;
    const lite = await startServer("read-lite");
    liteServer = lite.server;
    liteUrl = lite.url;
  });

  afterAll(async () => {
    await fullServer?.stop();
    await liteServer?.stop();
    if (mcpevalHome) await rm(mcpevalHome, { recursive: true, force: true });
  });

  it("uses mcpeval >= 0.6.0", async () => {
    const res = await runMcpeval(["--version"], { ...process.env });
    expect(res.code, res.stderr).toBe(0);
    const parsed = parseSemver(res.stdout);
    expect(isAtLeast(parsed, [0, 6, 0]), `Expected mcpeval >= 0.6.0, got ${res.stdout.trim()}`).toBe(true);
  });

  it("passes every read-only probe and read-lite reduces catalog tokens", async () => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      MCPEVAL_HOME: mcpevalHome,
      MCPEVAL_HTTP_AUTHORIZATION: `Bearer ${TOKEN}`,
    };

    const fullRun = await runMcpeval(
      [
        "probe",
        "--server",
        "claude-companion",
        "--manifest",
        MANIFEST,
        "--arguments",
        ARGUMENTS,
        "--url",
        fullUrl,
        "--min-readiness",
        String(LOCAL_BEARER_READINESS),
        "--exclude-latency",
        "--format",
        "json",
      ],
      env,
    );
    expect(fullRun.code, `stderr: ${fullRun.stderr}\nstdout: ${fullRun.stdout}`).toBe(0);

    const fullReport = JSON.parse(fullRun.stdout) as ProbeReport;
    expect(fullReport.passed).toBe(true);
    expect(fullReport.gate.passed).toBe(19);
    expect(fullReport.gate.total).toBe(19);
    expect(fullReport.readiness.surface.tools).toBe(12);
    expect(fullReport.readiness.surface.exercised).toBe(12);
    expectLocalBearerReadiness(fullReport);
    expect(fullReport.cases.length).toBe(19);
    for (const c of fullReport.cases) {
      expect(c.passed, `case ${c.id} (${c.probe}) failed: ${c.reason ?? ""}`).toBe(true);
    }

    const liteArgsPath = join(mcpevalHome, "lite-arguments.json");
    await writeFile(
      liteArgsPath,
      JSON.stringify({
        note_read: { path: "Notes/Pelican.md" },
        related_notes: { path: "Notes/Pelican.md" },
      }),
    );

    const liteRun = await runMcpeval(
      [
        "score",
        "--server",
        "claude-companion-lite",
        "--arguments",
        liteArgsPath,
        "--url",
        liteUrl,
        "--min-readiness",
        String(LOCAL_BEARER_READINESS),
        "--exclude-latency",
        "--format",
        "json",
      ],
      env,
    );
    expect(liteRun.code, `stderr: ${liteRun.stderr}\nstdout: ${liteRun.stdout}`).toBe(0);

    const liteReport = JSON.parse(liteRun.stdout) as ProbeReport;
    expectLocalBearerReadiness(liteReport);
    expect(catalogTokens(liteReport)).toBeLessThan(catalogTokens(fullReport));
  }, 60_000);
});

function expectLocalBearerReadiness(report: ProbeReport): void {
  // The loopback bridge uses a manually provisioned token and has no OAuth issuer.
  // Fail for every lost check other than the standard's OAuth discovery check.
  expect(report.readiness.standard).toBe("mcpeval-standard/3");
  expect(report.readiness.score).toBe(LOCAL_BEARER_READINESS);
  const lost = report.readiness.areas.flatMap((area) => area.checks.map(({ id, tool, reason }) => ({ id, tool, reason })));
  expect(lost).toEqual([{ id: "protocol.auth-challenge", tool: null, reason: "protocol-auth-no-metadata" }]);
}
