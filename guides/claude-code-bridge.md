# Desktop agents: CLI first, MCP when needed

Companion itself does not require MCP. Its in-app agent already works directly
with the open vault.

On desktop, use the integration that matches the client:

- **Claude Code, Codex, OpenCode, or Antigravity inside Companion chat:** choose the CLI backend in the model picker or guided setup. It runs
  the installed, signed-in command (`claude`, `codex`, `opencode`, or `agy`) and does not require the background
  MCP bridge. An [ACP agent](auth.md#agent-client-protocol-agents) runs the same way from a command you enter.
- **Claude Code and other terminal agents:** use the official Obsidian CLI and
  the portable `obsidian-agent` workflows by default.
- **Claude Desktop:** use Companion's read-only loopback MCP bridge because
  Claude Desktop is not a general shell agent.
- **Advanced live-vault API:** MCP remains available when a client needs
  Companion-specific research, semantic-search, ontology, or controlled-write
  tools.

## 1. Set up Claude Code without MCP

Open **Options → Desktop integrations** from any Companion page and choose
**Set up Claude Code**. Companion verifies both CLIs, explains the external
changes, and—only after confirmation—installs or re-enables the plugin for the
open vault only, running these in the vault folder:

```bash
claude plugin marketplace add cavi-ai/plugins --scope project
claude plugin install obsidian-agent@cavi-ai --scope project
```

Claude Code records both in the vault's `.claude/settings.json`; its user
settings are not touched, so the plugin's skills load only in this vault. When
the MCP bridge is on, setup also adds `obsidian-vault` to the vault's
`.mcp.json` (see [Codex and Antigravity](#codex-and-antigravity) for the
connector it runs). The commands use fixed argument arrays rather than a shell.
Companion does not install Claude Code or Obsidian itself. Once ready, **Open
terminal at vault** opens the external terminal at this vault; run `claude`
there and use an `obsidian-agent` workflow.

Manual prerequisite, in Obsidian 1.12.7 or newer — two steps, both Obsidian's own:

1. *Settings → General → **Command line interface*** turns the CLI on.
2. *Settings → General → **Set up CLI to work in the terminal** → Register* puts
   the command on `PATH`. On macOS this asks for your password and links
   `/usr/local/bin/obsidian`; on Linux it places `~/.local/bin/obsidian`; on
   Windows it adds the Obsidian folder to your user `PATH`.

Companion cannot do either step — placing the command needs elevation Obsidian
asks for itself — so when the CLI is missing, **Desktop integrations** offers
**Open Obsidian CLI settings**, which lands on that page. Companion's own checks
look at all three registration targets and the CLI binary shipped inside
Obsidian, so they do not depend on your shell `PATH`.

The CLI answers only while it can reach the running Obsidian. If Companion
reports it as **installed, not responding**, the command is there but the app is
not reachable — restart Obsidian, or toggle *Command line interface* off and on
to re-register it. That is a different problem from **not found**, which means no
CLI is installed.

## 2. Connect Claude Desktop

Open **Desktop integrations → Connect Claude Desktop** (macOS and Windows).
Companion then:

1. enables its token-required loopback server with writes off;
2. writes the bridge address, token and vault name to a user-only file outside
   the vault (`Companion for Claude/bridge.json` in the system's application
   data folder); and
3. opens the **Obsidian vault (Companion for Claude)** extension in Claude
   Desktop. Click **Install**; it asks for no settings.

Claude Desktop starts the extension for its chats and for its Cowork and Code
sessions. It stays connected while Obsidian is closed: calling a vault
tool opens the vault in Obsidian and answers once the bridge is up. When the
port or token changes, Companion updates the file the next time the bridge
starts, so the extension never needs reinstalling.

### Codex and Antigravity

**Desktop integrations → Codex and Antigravity** lists each command-line agent
it finds and offers **Connect Codex** and **Connect Antigravity**. Each one
enables the read-only bridge, writes this vault's own connection file
(`Companion for Claude/vaults/<vault>-<id>/bridge.json`) and a small connector
script (`Companion for Claude/server/index.js`), and sets `obsidian-vault` in
the vault's own config file for the CLI:

| CLI | File in the vault | Entry |
|---|---|---|
| Codex | `.codex/config.toml` | `[mcp_servers.obsidian-vault]` |
| Antigravity | `.agents/mcp_config.json` | `mcpServers["obsidian-vault"]` |
| Claude Code | `.mcp.json` | `mcpServers["obsidian-vault"]` |

Each entry runs `node "<connector script>" "<this vault's connection file>"`.
The CLI's user configuration is never written, so the tools load only in this
vault, and each vault's entry reaches that vault's bridge. Codex loads a
project's `.codex/config.toml` once the vault folder is trusted. No token is
written to the vault. The connector needs Node.js on the PATH the CLI runs
with, and behaves like the Claude Desktop extension: it starts while Obsidian
is closed, opens the vault when a vault tool is called, and follows port and
token changes. Start a new CLI session in the vault folder after connecting.

## 3. Advanced bridge settings

*Settings → Companion for Claude → Agent bridge — MCP server (desktop)*

![MCP bridge settings with loopback address, masked token, and running status](../assets/mcp-bridge-settings.png)

| Setting | Default | Notes |
|---|---|---|
| **Enable MCP server** | Off | Starts the loopback server. Claude Desktop one-click setup enables it explicitly. |
| **Port** | `22360` | Loopback only. Any port 1–65535. |
| **Access token** | generated | Required by clients as a bearer token. Stored as a password field, with a **Regenerate** button. |
| **Allow writes** | Off | Lets connected clients mutate the vault. One-click setup never enables this. |
| **Write folder** | `Claude/Inbox` | Default folder for notes created over MCP. |

A live status line shows `✓ Running at http://127.0.0.1:<port>/mcp`, or tells you
the port is in use.

The bridge token lives in your device's encrypted secret storage, not in the
vault — see [auth.md](auth.md). Setting `OBSIDIAN_COMPANION_MCP_TOKEN` in your
environment keeps it out of plugin data. Connection snippets are masked by
default; copy buttons still copy the working value.

For an advanced CLI MCP connection instead of the default workspace connector:

```bash
claude mcp add --transport http obsidian-vault http://127.0.0.1:22360/mcp --header "Authorization: Bearer <token>"
agy mcp add --header "Authorization: Bearer <token>" obsidian-vault http://127.0.0.1:22360/mcp
codex mcp add obsidian-vault --url http://127.0.0.1:22360/mcp --bearer-token-env-var OBSIDIAN_COMPANION_MCP_TOKEN
```

OpenCode and Gemini CLI read the connection from their own config files. The
**Connection snippets** row has a copy button for each.

OpenCode, in `~/.config/opencode/opencode.json` or a project's `opencode.json`:

```json
{
  "mcp": {
    "servers": {
      "obsidian-vault": {
        "type": "remote",
        "url": "http://127.0.0.1:22360/mcp",
        "oauth": false,
        "headers": { "Authorization": "Bearer <token>" }
      }
    }
  }
}
```

Gemini CLI, in `~/.gemini/settings.json` or a project's `.gemini/settings.json`:

```json
{
  "mcpServers": {
    "obsidian-vault": {
      "httpUrl": "http://127.0.0.1:22360/mcp",
      "headers": { "Authorization": "Bearer <token>" }
    }
  }
}
```

When `OBSIDIAN_COMPANION_MCP_TOKEN` is set, the snippets reference it instead of
the token: `{env:OBSIDIAN_COMPANION_MCP_TOKEN}` for OpenCode and
`${OBSIDIAN_COMPANION_MCP_TOKEN}` for Gemini CLI.

## 4. Portable workflow boundary

The Companion MCP bridge is a specialized, optional live-vault integration. It
is not a dependency of portable workflows.

For portable vault workflows, install the separate `obsidian-agent` plugin. It
uses the official Obsidian CLI, does not read Companion's MCP settings, and works
without Companion:

```text
/plugin marketplace add cavi-ai/plugins
/plugin install obsidian-agent@cavi-ai
```

Enable the official CLI in Obsidian 1.12.7 or newer and verify that `obsidian`
is on `PATH`. Try a portable command such as
`/obsidian-agent:vault-synthesis "Summarize the project"`.

## The tool reference

Check `tools/list` for the current session. The `read-lite` and `research`
profiles are read-only subsets. Writes require the `full` profile and
*Allow writes*. Some tools also depend on individual feature settings.

### Reads

| Tool | Purpose |
|---|---|
| `vault_search` | Search by meaning and keyword; returns matches with a snippet |
| `related_notes` | Find semantic neighbors when the index is available |
| `note_read` | Read Markdown by path. Use `offset` and `maxChars` to page through long notes |
| `list_recent` | Most recently modified notes |
| `vault_tags` | Existing tags with usage counts, for consistent tagging |
| `list_titles` | List paths and titles. Pass `nextCursor` as `cursor` until exhausted |
| `get_backlinks` | Notes linking to a given note |
| `get_outgoing_links` | Notes a given note links to |
| `frontmatter_query` | Find notes by `field` and optional `value` |
| `ontology_get` | Resolved ontology types, properties, relations, and ancestry |
| `research_project_read` | Check counts, sample paths, issues and project health |
| `research_audit` | Audit a research project, returning actionable JSON findings |
| `web_search` · `web_fetch` | Search the web or read a public page when enabled |

### Writes (gated behind *Allow writes*)

| Tool | Purpose |
|---|---|
| `memory_record` | Record a memory when memory write-back is enabled |
| `note_create` | Create a note or a typed [research question](research-workbench.md#research-questions) |
| `note_append` | Append text or create the note if missing |
| `note_update` | Replace the whole note including frontmatter, or a single section |
| `note_patch` | Replace, append, or prepend one heading, block, frontmatter key, or document target |
| `update_frontmatter` | Merge tags and writable fields. Companion protects record ownership |
| `note_move` | Rename/move a note, rewriting backlinks automatically |
| `base_create` | Emit a `.base` database view over frontmatter |
| `canvas_create` | Emit a `.canvas` mind map with auto-layout, wired to real notes |
| `ontology_propose` | Validate and propose a new ontology schema note |
| `research_project_create` | Create a research project |
| `research_source_import` | Import a source. Verify the saved text because web capture can fall back to metadata alone |
| `research_evidence_capture` | Capture a provenance-linked evidence card |
| `research_evidence_locate` | Add or correct a passage locator |
| `research_evidence_review` | Mark evidence `reviewed` or `rejected` |
| `research_claim_create` | Create a claim with supporting/challenging/contextual relations |
| `research_claim_link` | Link evidence to a claim under a relation |
| `research_claim_review` | Record a claim decision and optional limitation |
| `research_outline_generate` | Generate an evidence-backed outline preserving provenance |

Use the tool names and input schemas returned by discovery. In Companion
chat, approval applies per action unless granted for the session.

The client direction works too: the in-chat agent can consume **external MCP
servers** configured under *Settings → Companion for Claude → Connect apps & tools → Add tool server* — HTTP or
(desktop) stdio, namespaced per server, each call confirmed. See
[agent-mode.md](agent-mode.md#external-mcp-servers).

## Protocol surface

The HTTP bridge and the stdio connector serve MCP revision `2026-07-28` and no
other. There is no handshake and no session: every request carries its protocol
version and client capabilities in `_meta`, mirrored in the
`MCP-Protocol-Version`, `Mcp-Method` and `Mcp-Name` headers over HTTP, and
`server/discover` reports what the bridge supports. A client on another revision,
or one that sends `initialize`, gets error `-32022` naming the supported
revision. The bridge exposes vault notes as paginated `obsidian://vault/`
resources and exposes built-in workflows plus user prompt templates through MCP
prompts. It does not open an SSE stream.

## What `obsidian-agent` adds separately

The universal package exposes portable capabilities built on a shared
grounding discipline: cite real notes, never fabricate, preview writes, and
verify changes. Claude Code retains thin `/obsidian-agent:` command adapters;
other hosts load the same canonical AgentSkills-compatible workflows.

| Area | Commands / skills |
|---|---|
| **Knowledge** | `vault-synthesis` (grounded, cited "what do I know about X"), `vault-recall`, `connection-finder`, `source-digest` |
| **Hygiene** | `consistent-tagging`, `wikilink-weaver`, `moc-builder`, `frontmatter-normalizer`, `note-splitter`, `dedup-merge` |
| **Writing** | `outline-to-draft`, `daily-rollup`, `meeting-cleanup`, `summarize-and-link` |
| **Build** | `plan-to-spec`, `tracker-driver`, `build-retrospective`, `task-harvester`, plus the `build-from-spec` command |
| **Advisor personas** | `manifest` with a lens — `pm`, `feature`, `content`, `infra`, `research`, `risk` — plus the separate `manifest-vault` audit: survey the vault and produce grounded, prioritized Markdown or Mermaid output. All share the `manifest-core` spine. |
| **Foundations** | `vault-grounding` and the official Obsidian CLI helper |

The typed `research-workbench` workflow requires the Claude adapter and
Companion tools. The portable `source-digest` workflow works with plain notes.

Full list and host-specific installation guidance:
[`obsidian-agent`](https://github.com/cavi-ai/obsidian-agent#readme).

## Security model

This is the security-sensitive part of the plugin, and it's deliberately narrow:

- **Loopback only.** The server binds `127.0.0.1`. Your vault is never reachable from the network.
- **A non-empty bearer token is mandatory.** Startup fails outright without one. There is no tokenless mode.
- **Constant-time token comparison**, so a wrong token leaks nothing through timing.
- **Loopback `Host` enforcement.** Requests whose `Host` header isn't a loopback value are rejected with 403 — defense in depth against DNS rebinding, where a page on an attacker domain resolving to `127.0.0.1` would carry that domain as `Host`.
- **Origin enforcement.** Native clients send no `Origin` and receive no CORS headers. A browser request is accepted only from an `http(s)` page on `localhost`, `127.0.0.1` or `[::1]`, whose origin is echoed back; any other `Origin`, including `null`, gets 403 before the token is checked, preflights included.
- **Writes off by default**, and separately gated from reads.
- **Only `/mcp` is routed**; any other path 404s. `POST` carries JSON-RPC,
  `OPTIONS` handles CORS, and any other method returns 405.
- **In-chat CLI bridges are conversation-scoped.** Each live Claude Code
  session receives its own ephemeral port and token, so its approval callback,
  agent mode, and Plan Mode cannot be rebound by another conversation.

Reporting policy and boundaries: [`SECURITY.md`](https://github.com/cavi-ai/claude-obsidian/blob/f971082315199b163993ef1153f565c6654058dc/SECURITY.md).

## Troubleshooting

- **"Not running — check the port isn't in use."** Another process holds the port. Change it and re-copy the snippet.
- **"Unsupported protocol version" from the client.** Update the client to one that speaks MCP `2026-07-28`. For Claude Desktop, open **Desktop integrations → Connect Claude Desktop** and install the offered extension update.
- **`companion-vault` reports "Bridge initialize failed with HTTP 400".** Open **Desktop integrations → Cross-project vault skill → Reinstall vault skill** to replace the installed `companion-vault.mjs`.
- **401 from the client.** The token doesn't match. Regenerate, or check whether `OBSIDIAN_COMPANION_MCP_TOKEN` is set and shadowing the stored one.
- **403 from the client.** Something rewrote the `Host` header to a non-loopback value. Connect to `127.0.0.1` or `localhost` directly.
- **Write tools missing from the client's tool list.** *Allow writes* is off — that's the gate working.
- **Nothing responds.** Obsidian is closed, or the vault with Companion enabled isn't open.

## Pairs well with kepano's Obsidian Skills

Steph Ango (@kepano, Obsidian's CEO) publishes
[obsidian-skills](https://github.com/kepano/obsidian-skills) for Obsidian
Flavored Markdown, Bases, JSON Canvas, `obsidian-cli`, and Defuddle web clipping.
His skills teach Claude the *file formats* and work on vault files directly — even
with Obsidian closed. This bridge works the *live, running* vault. They're
complementary; install both.
