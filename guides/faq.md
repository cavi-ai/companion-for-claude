# FAQ

## Is it free?

The plugin is free and MIT-licensed — the whole feature set, no paid tier, no
account with us.

You pay Anthropic for model usage, either with an API key or through a Claude
subscription using the desktop Claude Code backend or a long-term token. Or run
[local models](local-models.md) and pay nothing at all, which also covers
semantic search: the built-in embedding model runs on-device.

See [auth.md](auth.md) for the backend and credential choices and the caching
rates that keep vault work cheap.

## Does it work on mobile?

Mostly, yes. Chat, agent mode, artifacts, the research desk, and semantic
search — including building the index — all work on mobile.

Four things need special handling because they rely on a desktop-local runtime:

- **CLI chat** — Claude Code, Codex, OpenCode, Antigravity, and ACP agents run only on desktop; use a direct
  API credential on mobile.
- **The MCP bridge** — it runs an HTTP server. Use cloud sessions on mobile instead.
- **Ollama** — local chat and embedding models need a localhost server. Utility
  work can use a reachable LAN/remote endpoint; if only a loopback endpoint is
  configured, Companion asks before using Claude for that mobile session.
- **Session capture** — it reads Claude Code and Codex sessions from disk and OpenCode's through its CLI. Browsing already-captured memory works fine on mobile.

On mobile the settings tab collapses those into one *🖥 Desktop-only features*
note, so nothing looks broken.

## Where do my notes go?

To the model provider you configured, and nowhere else. There is **no telemetry,
no analytics, and no phone-home** — the source contains no analytics SDK, no
tracking pixel, and no usage-reporting call.

Direct network requests made by Companion are listed below. Desktop CLI backends
contact their own configured providers and services.

| Host | When |
|---|---|
| `api.anthropic.com` (or your gateway) | Chat, utility, and cloud-session requests |
| `models.dev` (or your **Price catalog URL**) | Public model prices when a session cost is about to be shown: once a day, or again after ten minutes when a lookup brought no prices; off when the URL is empty |
| `localhost:11434` | Your own Ollama server, if enabled |
| The OpenAI-compatible endpoint you configure | Chat, utility, and embedding requests routed to that endpoint |
| `huggingface.co` + `cdn.jsdelivr.net` | One-time embedding-model download, only after you click **Download** |
| `api.openalex.org`, `api.crossref.org`, `export.arxiv.org` | Scholarly Discover searches, only on an explicit action |
| `api.zotero.org` | Resolving a Zotero source on an explicit import, only if you configured a user id |
| `api.github.com` | Cloud replies from your configured vault repo, or Gist publishing when you request it |
| `html.duckduckgo.com` or `api.search.brave.com` | Agent web search, only on an explicit search and only if you enabled the tool |
| The page a web-fetch tool call names | Agent web fetch, only on an explicit tool call and only if you enabled the tool |
| A page you asked to capture or fetch | Web-source capture, attach-page, or the agent's web fetch tool |
| The source page of a clip that arrives empty | Source enrichment, only for an inbox clip with no body and only after you allow automatic enrichment or enrich it yourself |
| `www.reddit.com`, `old.reddit.com` | Reading a Reddit post from Reddit's own feed when one of the pages above is a Reddit post |
| Any MCP server URL you configure | External MCP client tools, on explicit agent tool calls |

On desktop, two optional features touch files outside the vault: session capture
reads the sessions of the agents you select (Claude Code and Codex from their own
folders, OpenCode through its CLI), and "open artifact in browser" writes a temp HTML file. Semantic search reads every note in your vault
to build a local index. Desktop filesystem integrations are disabled on mobile.

## API key or subscription?

Either. An **API key** works on desktop and mobile and bills your Anthropic API
account. On desktop, **Claude Code**, **Codex**, **OpenCode**, and **Antigravity** use the
installed CLI’s sign-in without storing its credential in Companion. A **long-term OAuth token** from
`claude setup-token` is the direct-API subscription alternative.

Both are first-class. What isn't supported is a pasted browser session cookie from
claude.ai — that's outside the plugin's auth surface by design. Details in
[auth.md](auth.md).

## Why is my vault safe from artifact HTML?

Artifacts are model-generated HTML, so they're treated as untrusted. Each one
renders in an `<iframe sandbox="allow-scripts">` **without** `allow-same-origin`,
so it has no access to Obsidian's DOM, your vault, or your cookies. On top of that
a CSP with `connect-src 'none'` blocks `fetch`, `XHR`, `sendBeacon`, and
WebSockets outright, `form-action 'none'` blocks submissions, and images/fonts/media
are restricted to `data:`/`blob:`.

Scripts still run, so charts and interactions work — they just have nowhere to send
anything. Full policy in [artifacts.md](artifacts.md#the-sandbox).

## Claude Code can't connect

Work down this list:

1. **Is Obsidian open?** The bridge only runs while the app does.
2. **Is the server enabled?** *Settings → Companion for Claude → Agent bridge — MCP server (desktop)*. The status line reads `✓ Running at http://127.0.0.1:<port>/mcp` when it's up.
3. **Port in use?** The status line says so. Change it and re-copy the snippet.
4. **401?** Token mismatch. Regenerate it, or check whether `OBSIDIAN_COMPANION_MCP_TOKEN` is set and shadowing the stored value.
5. **403?** Something sent a non-loopback `Host` header. Connect to `127.0.0.1` or `localhost` directly.
6. **Write tools missing from the tool list?** *Allow writes* is off — that's the gate working, not a bug.

More in [claude-code-bridge.md](claude-code-bridge.md#troubleshooting).

## Which models can I use?

The chat header lists each Claude model once. Picking another Claude model keeps
the current Claude connection. Use the shortcuts below the list to switch the
same model between Auto, Claude API and Claude Code when available. Wide panes
offer the same choices in the composer.

Search by name, model ID or provider. With a direct API credential the Claude
list comes from the Models API; on Claude Code it comes from the installed
command. Other desktop CLIs, local endpoints and on-device models have separate
lists. Detect keeps your saved model even if the server omits it.

Use **Custom model id** in provider settings for a Claude or gateway model outside
the reported list. See [models and authentication](auth.md#models).

## Will it change my notes without asking?

Writes follow three separate gates:

- **Edits** use word-level inline review when the note is open and the red/green modal otherwise. Only accepted hunks are written — and that path stays available even with write tools off, because reviewing the diff *is* the approval.
- **Write tools** (create, append, move, Canvas, Bases, research records) ask for confirmation unless you select **Allow for this session**. Revoke that grant from the chat header’s write-permission button. Decline a call and the model is told, then carries on.
- **Plan Mode** — the Plan segment of the Ask / Plan / Act mode control in the composer hands Claude the read-only tool set only, whatever your settings say. Use it when you want a proposal, not an action.

If Claude is asked to write with writes off, it's instructed to say so plainly
rather than pasting note content into chat as though it had been saved. See
[agent-mode.md](agent-mode.md#the-guardrails).


## Store version or BRAT?

Use the community store — that's the released, reviewed build. Use
[BRAT](obsidian://show-plugin?id=obsidian42-brat) with
`cavi-ai/companion-for-claude` only if you want pre-release builds.

## Something's broken — where do I report it?


Bugs and feature requests: a GitHub issue. Suspected vulnerabilities: **not** a
public issue — follow [`SECURITY.md`](https://github.com/cavi-ai/claude-obsidian/blob/bcfeb3aa66bc3741cd7f31a268457accc7dabf5f/SECURITY.md).
