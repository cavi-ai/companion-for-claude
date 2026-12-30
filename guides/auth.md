# Authentication & cost

Companion can run desktop chat through an installed Claude Code, Codex,
OpenCode, or Antigravity CLI, or talk directly to Anthropic with a credential you provide. There is no Companion
service or account in between.

*Settings → Companion for Claude → Chat & models → Provider & model*

## CLI backends (desktop)

Choose Claude Code, Codex, OpenCode, or Antigravity in the chat header’s model picker, the
guided setup wizard, or provider settings. Companion runs the installed command and leaves its sign-in
credentials with the CLI. If needed, sign in through that command’s own interface:
`claude auth login`, `codex login`, `opencode auth login`, or `agy`.

Conversations retain their own CLI session state. Vault writes use Companion’s
confirmation flow, including an explicit grant for the current chat session.
Utility tasks such as summaries, tagging, and source enrichment use their own
configured provider.

### Agent Client Protocol agents

Choose **ACP agent** to chat through any agent that speaks the
[Agent Client Protocol](https://agentclientprotocol.com) over stdio. Enter the command that
starts it in **ACP agent command** or in guided setup, for example `gemini --acp` or
`opencode acp`, then check it. Quote a path that contains spaces. The agent signs in with
its own command, and the model picker lists the models it reports.

The agent starts in your vault folder and uses its own tools and settings. Each permission
it requests opens a dialog with the full action, and an approval covers that action only.
Plan Mode, and chats with vault writes turned off, refuse requests to edit, move, delete or
execute. What an agent does without asking follows its own configuration. Vault tools
need an agent that accepts MCP servers over HTTP.

## Three direct API modes

### API key (default, recommended)

Paste an Anthropic API key from the
[Console](https://console.anthropic.com/settings/keys). It's sent as the
`x-api-key` header. This is the standard, community-store-safe path — the one to
pick unless you have a reason not to.

Usage bills to your Anthropic API account.

### Long-term OAuth token (subscription)

If you have a Claude subscription, you can bill usage to your plan instead of
buying API credits. Generate a long-term token with the Claude Code CLI:

```bash
claude setup-token
```

Paste the resulting `sk-ant-oat…` token. It's sent as `Authorization: Bearer`
along with `anthropic-beta: oauth-2025-04-20`.

Subscription tokens require the request to present as Claude Code: Companion
prepends Anthropic's Claude Code identity string as the first system block, with
your own system prompt after it. Wrong ordering returns a 429 `rate_limit_error`
that reads as "out of usage" while credits are unaffected. Companion handles the
ordering.

An OAuth token sent on `x-api-key` is rejected with 401. Companion selects the
header from the credential's shape, so pasting a token into the key field still
works.

### Import from the environment

Reads from the process environment, mirroring SDK precedence:

| Variable | Used as |
|---|---|
| `ANTHROPIC_API_KEY` | Checked first. Header scheme picked from its shape. |
| `ANTHROPIC_AUTH_TOKEN` | Used if no key. Always a `Bearer` credential — gateway tokens and subscription OAuth. |
| `ANTHROPIC_BASE_URL` | Base URL, unless overridden in settings. |

`ANTHROPIC_AUTH_TOKEN` never goes on `x-api-key` (that 401s), and the OAuth beta
header is attached only to genuine `sk-ant-oat…` tokens — a plain gateway bearer
token must not carry it.

## Base URL override

**API base URL** points any of the three direct API modes at a gateway or proxy
instead of `https://api.anthropic.com`. Trailing slashes are normalized, so both
`https://gw.example.com` and `https://gw.example.com/` work.

An explicit setting wins over `ANTHROPIC_BASE_URL`.

## Verifying it works

Click **Save & test connection**. It sends a one-token request to the model you
selected, so a connection test costs almost nothing and proves that model is
available to your credential. Before you choose a model, it requests the model
list instead, which proves the credential. Failures come back as actionable messages rather than
raw HTTP errors.

## Models

Open the model button in the chat header to search choices grouped by backend.
Desktop CLI groups appear for available commands or the selected CLI backend.
Configured Ollama and compatible endpoints include their discovered models, and
the current configured model remains selectable. Wide panes repeat these choices
in the composer.

No Claude, Ollama or endpoint model is preselected: after you connect, pick one
from the list, and chat asks for a model until you do.

With an API key or OAuth token, the Claude choices are the models the Models API
(`GET /v1/models`) reports for that credential, newest first. The list follows
the base-URL override. On the Claude Code backend they are the models the
installed command reports. When a list cannot be loaded, only your chosen model
is shown.

**Custom model id** in provider settings selects a model not in the reported
Claude list, such as a gateway-specific name. Selecting a model from another
backend changes the chat route as well as the model.

## Cost and caching

Companion never sends an empty model id and never silently upgrades your model, so
your bill has no surprises in it beyond the requests you made.

**Prompt caching** is on for repeated context, which is the single biggest lever on
cost for vault work — the same notes ride along with message after message.
Relative to the base input rate:

| Bucket | Rate |
|---|---|
| Fresh input | 1× |
| Cache write | 1.25× |
| **Cache read** | **0.1×** |

For direct API credentials, the session cost estimate prices each bucket
separately, so what you see reflects what caching actually saved rather than
pricing every token as fresh input. Each request is priced on its own, at the
higher rate some models charge once a request's input passes a set size, and the
session shows the sum. Prices come from a public catalog,
`https://models.dev/api.json` by default, requested when a cost is about to be
shown: once a day, or again after ten minutes when a lookup brought no prices. A
model the catalog does not list, or lists with a price Companion cannot read,
shows token totals without a cost. Change the address in **Price catalog URL**, or empty it to turn
the lookup off.

CLI chat reports usage rather than an Anthropic API cost estimate; billing and
limits belong to the provider account used by that CLI.

Other levers: route bulk work to a local model, or let the Auto backend keep you
running when usage runs out — see [local-models.md](local-models.md).

## Where credentials are stored

The CLI backends keep their sign-in credentials outside Companion. Every
credential Companion does hold — the API key, the OAuth token, the custom-endpoint
key, the Zotero and Brave Search keys, the MCP bridge token, and the two cloud
tokens — goes into your device's encrypted secret storage. None of them is written
to the vault, so none of them rides vault sync. Obsidian's store relies on the
operating system for that encryption; on Linux it needs kwallet, kwallet5,
kwallet6, or gnome-libsecret installed.

Companion confirms each credential by reading it back before removing it from
`data.json`. A store that refuses the write — no keyring on Linux, or any backend
failure — leaves the credential in `data.json` rather than dropping it from both
places, and settings says so in a callout at the top of the
tab. You never lose a key to a storage backend that isn't there.

A credential held in `data.json` moves into secret storage, and is blanked in the
file, the next time Companion loads and the store accepts it. That move does not
un-leak a copy that already synced or was committed — **rotate anything that was
in a synced vault**. Companion says the same thing once, after the move.

## Key safety

- Credentials are never logged.
- They leave your device only in requests to Anthropic, or to the gateway you configured.
- The API-key and token fields render as password inputs, so the settings tab is safe to screen-share.
- The [MCP bridge](claude-code-bridge.md) token also honours `OBSIDIAN_COMPANION_MCP_TOKEN`, which keeps it out of plugin data.

See [faq.md](faq.md) for what else does and doesn't leave your machine.
