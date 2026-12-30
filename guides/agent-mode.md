# Agent mode

In agent mode the model works the vault itself instead of answering from
whatever you pasted. It searches, reads, follows links, and — when you allow
it — writes, all inside a single turn, with every step shown to you. The agent
runs through the direct Claude API, a signed-in desktop CLI,
or **fully local** on a tool-capable Ollama model — see
[Runs on local models](#runs-on-local-models).

## The loop

One turn is not one request. It's a loop:

1. Claude streams a response. If it wants a tool, the stream ends with a tool request instead of a final answer.
2. Companion runs the requested tools **in the order Claude asked for them**, rendering a chip per call.
3. The results are fed back as a new message and Claude streams again — now with the notes it just read.
4. Repeat until Claude answers without asking for a tool, or the iteration cap is hit.

Failures don't kill the turn. A malformed argument, a missing note, or a write you
declined all come back to Claude as an error result, so it can adapt and try
something else.

## Tool chips

Every call renders as an expandable chip: the tool name, a summary of its
arguments, and a preview of what came back (green for success, flagged for error).
Chips are recorded with the conversation, so reopening an old chat shows the same
trace.

![Agent mode showing vault search and note read tool calls, with one result expanded](../assets/agent-tool-chips.png)

## What Claude can do

**Reads** depend on the enabled features.

| Tool | What it does |
|---|---|
| `vault_search` | Search by meaning and keyword (semantic when enabled, otherwise keyword) |
| `related_notes` | Find semantic neighbors when the index is available |
| `note_read` | Read Markdown by path. Follow the returned offset for truncated notes |
| `list_recent` | List the most recently modified notes |
| `vault_tags` | List existing tags with usage counts |
| `list_titles` | List paths and titles. Pass `nextCursor` as `cursor` until exhausted |
| `get_backlinks` | Notes linking to a given note |
| `get_outgoing_links` | Notes a given note links to |
| `frontmatter_query` | Find notes by `field` and optional `value` |
| `ontology_get` | Inspect the resolved vault ontology or one type and its ancestors |
| `research_project_read` | Read a research project snapshot |
| `research_audit` | Audit a research project and return findings |

**Web tools — off by default, enabled individually in settings:**

| Tool | What it does |
|---|---|
| `web_search` | Search the public web (DuckDuckGo keyless, or Brave with an API key); explicit searches only |
| `web_fetch` | Read one public page as clean readable markdown — after a search, or a URL you gave it |

Web results come back with URLs the model is told to cite. Both tools also join
the [MCP bridge](claude-code-bridge.md) catalog when enabled.

**Writes — only with *Allow write tools* on. Each asks first unless you grant access for the session:**

| Tool | What it does |
|---|---|
| `memory_record` | Record a memory when memory write-back is enabled |
| `note_create` | Create a note or a typed [research question](research-workbench.md#research-questions) |
| `note_append` | Append text or create the note if missing |
| `note_update` | Replace the whole note including frontmatter, or one section |
| `note_patch` | Replace, append, or prepend one heading, block, frontmatter key, or document target |
| `update_frontmatter` | Merge tags and writable fields. Companion protects record ownership |
| `note_move` | Rename/move a note, rewriting backlinks |
| `canvas_create` | Build a `.canvas` mind map wired to real notes |
| `base_create` | Build a `.base` database view over frontmatter |
| `ontology_propose` | Validate and propose a new ontology schema note |
| `research_project_create` · `research_source_import` | Create a project or import a source |
| `research_evidence_capture` · `research_evidence_locate` · `research_evidence_review` | Capture a passage, set a locator and record a review decision |
| `research_claim_create` · `research_claim_link` · `research_claim_review` | Create a claim, link evidence and record a review decision |
| `research_outline_generate` | Save a grounded outline from selected claims |

In chat, `propose_note_edit` lets you review individual changes. The
[MCP bridge](claude-code-bridge.md) has its own permissions and tool list.

## Runs on local models

The agent is not Claude-only. On the **Local only** backend — or after an
offline fallback — the same loop runs against your Ollama server, with the same
vault tools, write confirmations, and Plan Mode. The gate is the *model*, not
the provider: Companion reads each model's metadata (`/api/show`) and only
offers the agent when it reports **tool support**. Settings badges every detected model with its tools/thinking
capabilities; if the selected model lacks tools the agent switches off with an
explanatory notice rather than silently plain-chatting. A **reasoning
indicator** in the composer lights up whenever the current backend thinks
before answering (Claude with thinking on, or a local model with thinking
metadata).

## External MCP servers

Companion is the two-way hub: as well as *serving* the vault over the bridge,
the agent can *consume* tools from external MCP servers — configured under
*Settings → Companion for Claude → Connect apps & tools → Add tool server* (HTTP servers work on mobile too;
stdio commands run on desktop). Each server's tools appear to the model as
`mcp__<server>__<tool>`, so they can never collide with vault tools. External
calls are confirm-per-call like vault writes (the session grant covers them),
and Plan Mode excludes them. A per-server **Test connection** button verifies
the URL/command and counts the exposed tools.

## Editing notes: diffs, not writes

Changing an existing note doesn't go through the write tools. Claude calls
`propose_note_edit` with exact string replacements. When the target note is
open, Companion renders word-level additions and removals directly in the
editor with per-hunk controls; otherwise it opens the red/green review modal.
Only accepted hunks are written, and Claude is told which ones those were.

![Per-hunk edit review with independent accept and reject controls](../assets/diff-review.png)

`propose_note_edit` is not classified as a write tool, so it remains available
with *Allow write tools* off. Each replacement must match the note exactly once,
so Claude includes surrounding lines to disambiguate.

## Plan Mode

The Ask / Plan / Act mode control in the composer switches to Plan for the conversation.

While it is on:

- Claude gets the **read-only tool set only** — write tools are excluded regardless of your *Allow write tools* setting.
- `propose_note_edit` isn't offered either, so the turn ends in a plan rather than an edit proposal.
- Claude is instructed to explore first (search and read the relevant notes), then propose concrete ordered steps naming the vault paths involved.

Switch the mode control to Act to execute. Plan Mode is per-conversation and never persisted; a
fresh chat starts with it off.

The write tools are withheld from the request rather than discouraged by prompt.

## The guardrails

- **Write confirmation.** Each write tool call asks first unless you select **Allow for this session**. The header’s write-permission button revokes that grant. Decline a call and Claude gets "User declined." and carries on.
- **Fail closed.** If the confirmation handler isn't wired up, write tools return an error rather than running. A mis-wired caller cannot mutate the vault.
- **Iteration cap.** *Max tool iterations per turn* (default 10, range 1–20) bounds the loop. On hitting it you get a notice — "Stopped after N tool iterations — ask me to continue if the answer is incomplete" — not a silent truncation.
- **Result truncation.** A single tool result is capped at 8,000 characters, and the cut is labelled inline so Claude knows something was omitted rather than assuming it read everything.
- **Stop anytime.** Aborting a turn stops the loop between tool calls; nothing further runs.

## How Claude is told to behave

Agent mode appends an instruction block to the system prompt. The rules that
matter to you:

- Search or read before answering anything the vault could answer — never guess at note contents.
- Cite the vault paths actually used, and prefer `[[wikilinks]]` in prose.
- Never fabricate a note, path, or quote; if the vault doesn't have it, say so.
- Only create or modify notes when asked, and describe what changed.
- If asked to write with writes off, say so plainly — **never paste note content into chat as if it had been saved**.
- Prefer `propose_note_edit` over rewriting a note wholesale.
- Prefer `canvas_create` with `file` nodes pointing at real notes over text cards restating them.
- Discover real frontmatter property names with `frontmatter_query`/`vault_tags` before building a `base_create` view.

## Memory feeds back in

With session memory on (*Settings → Companion for Claude → Files & privacy → Session memory*,
desktop only, default folder `Claude/Sessions`), sessions of the agents you select there
(Claude Code, Codex, OpenCode) are digested into per-session notes, and those digests are consolidated into one
evolving **"What Claude Knows"** note.

That note is not injected into every prompt. The agent instruction tells Claude
to *look for it* — by `type: claude-memory` frontmatter via `vault_search` or
`frontmatter_query` — when durable context about your past work would help. So
memory arrives through the same visible tool calls as everything else, and you
can read, edit, or delete the note like any other.

Consolidation reads the newest digests only: up to 15 notes and 24,000
characters, oldest dropped first.

## Settings reference

*Settings → Companion for Claude → Vault access*

| Setting | Default | Effect |
|---|---|---|
| Let Claude use vault tools | On | Enables the read-only loop. Off = plain chat with pre-attached context only. |
| Allow write tools | On | Enables writes in Act mode. Calls ask first unless you grant access for the session. |
| Max tool iterations per turn | 10 | Rounds of search/read/write before the model must answer. |
| Web search tool | Off | Adds `web_search` (engine: DuckDuckGo keyless, or Brave with an API key). |
| Web fetch tool | Off | Adds `web_fetch` — read one public page per explicit call. |
| Provider web tools | Off | On the Anthropic API, the web tools turned on above run on the provider's servers instead, and Claude cites its sources as links. The provider bills the searches. This applies to standing orders too, so they can run billed searches while no one is watching. |
| Progress notes between tool calls | Off | On the Anthropic API, asks Claude for a short note before each tool call. Shown reasoning replaces the notes. A model that does not support them rejects the request. |

Plan Mode has no setting — it's the Plan segment of the Ask / Plan / Act mode
control in the composer, per conversation.

The agent runs in Companion chat through the direct API, Claude Code CLI, or a
tool-capable local model. The [MCP bridge](claude-code-bridge.md) exposes the
live vault to configured desktop clients, while cloud sessions provide a
mobile-friendly external path. Same vault, same write gates.
