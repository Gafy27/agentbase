# Tools come from Composio

agentbase no longer runs a tool gateway. The gateway swapped per-session placeholders for real keys on the way to Firecrawl and to
remote MCP servers, and it guarded user-supplied MCP addresses against SSRF. It is deleted, with its placeholder table, its route
compiler, its streaming relay and its SSRF guard. Tools now come from [Composio](https://composio.dev), through one MCP server entry per box.

## Why

- Each tool's API, auth flow and token refresh is Composio's to maintain, not ours. The gateway had to know each upstream's shape.
- A box's agent gets one MCP server, so its config has one entry to write, check and rewrite.
- The only thing a box holds is that entry: the session's MCP URL and the headers that carry the session's credential. The Composio API
  key never leaves the control plane.

## How it works

- **One session per box.** The first launch on a machine creates a Composio session for the person's enabled tools
  (`src/composio/box.ts`). Its id, MCP URL, estimated end and toolkits are stored on the machine's row.
- **Resume and renewal.** Each launch resumes the stored session while it is before its renewal margin and its toolkits are unchanged.
  Otherwise it creates a new one. A session Composio no longer has is replaced the same way.
- **Headers are asserted.** A session whose MCP endpoint has no headers fails the launch with an error naming the MCP origin and the
  Composio API origin. The box is never started with an unauthenticated entry.
- **Connect before start.** An enabled tool the person has not connected is left out of the box. The session starts with the connected
  tools, and its notices (a turn's status line) name the ones it left out, to connect in the Tools tab.
- **The entry reaches the agent as a file, not a command.** For a launch agentbase starts, Claude Code reads `mcp.json` in its config dir (`--mcp-config`). Codex reads
  `config.toml` in its home (`CODEX_HOME`), as an `mcp_servers` table. The credential is in that file only; the command line names the
  path.
- **Identity.** A person's Composio user id is an opaque id in `composio_identities`. No other table references it; every other table
  keys on the agentbase user id.
- **Tools** are Composio toolkit slugs such as `gmail`. A person picks them, and nothing in `config.json` lists them. The CLI
  (`agentbase connect gmail`, `agentbase tools enable|disable|connect`) and the desktop app's Tools tab both call the API:
  `GET /tools`, `POST /tools/:id/enable`, `DELETE /tools/:id`, `POST /tools/:id/connect`. The Tools tab also reads
  `GET /tools/catalog` (Composio's toolkits, with logos and search) and `GET /tools/connected` (the ones already connected). Enabling
  asks Composio whether it has the slug, so a typo is refused at once.

## Service ADEs (T3 Code)

A paired service ADE runs its agents itself, outside agentbase's launches, so it reads each agent's own default home. The tool entry
reaches those agents there, too (`src/ades/mcp.ts`, `src/composio/sweep.ts`):

- **Where.** Each agent that takes MCP servers names its default-home file in its definition (`homeMcp` on `AgentProvider`). Claude Code keeps
  its user-scope servers in `.claude.json` under `mcpServers` (with `CLAUDE_CONFIG_DIR` set, in that directory). Codex keeps them as
  `[mcp_servers.<name>]` tables in `config.toml`. Grok has no MCP support and is reported as taking no tools.
- **Only the managed entry.** The entry named `composio.serverName` is the one agentbase writes. The file's other servers, keys and
  comments are kept byte for byte, and the write is refused when the file does not parse or the edit would change anything else.
- **Recorded, not overwritten.** agentbase records a hash of the entry it placed. An entry changed outside agentbase is left as it is and
  reported on the machine. A removal touches only an entry agentbase placed.
- **When it runs.** The sweep runs on the server every `composio.syncSweepSeconds`. A sync is due when enabled tools change (the `/tools`
  routes), when the connected tools differ from the ones last synced, or when the session is within `renewMarginSeconds` of its end. A
  machine that is not running is not looked at, and nothing else touches the sandbox, so an idle machine stays idle.
- **Failures.** A failed sync is recorded on the machine (`tool_sync` in `GET /machines`, shown in the desktop's Machines view) with the
  message redacted, and retried after `composio.syncBackoffSeconds`, doubled per failure up to `composio.syncBackoffMaxSeconds`.

Claude Code also writes `.claude.json` itself, and keeps `backups/` copies of it in the same directory, so the header credential can be in
those backups. They sit in the sandbox's agent home, as the login does.

## What stayed on this side

Git forges are not Composio tools: enabling one is refused. GitHub, GitLab and Bitbucket keep their sealed
tokens, which git and `gh` use in the sandbox. GitHub is on a personal token for now; a GitHub App path exists in
`src/connectors/github/app.ts` (installation tokens scoped to the selected repositories) but no launch uses it yet.

## Configuration

| Key | Default | Meaning |
|---|---|---|
| `composio.baseUrl` | `https://backend.composio.dev` | The Composio API. The session's MCP endpoint must share its origin or Composio issues no credential. |
| `composio.sessionLifetimeSeconds` | `3600` | The estimated life of a session credential. See the open question below. |
| `composio.renewMarginSeconds` | `300` | A session this close to its estimated end is replaced before a launch uses it. |
| `composio.serverName` | `composio` | The name of the box's one MCP server entry. |
| `composio.sessionPreset` | `meta` | `meta` or `direct_tools`; see below. |

The control plane reads `COMPOSIO_API_KEY` from its environment. It is never in `config.json`, never on a command line, and never in a
sandbox. Without it, a person with enabled tools gets an error that says so; everything else still works.

## Choices

**Session preset.** `meta` exposes Composio's search and execute tools, so the schema the agent carries stays the same size as the
toolkits grow. `direct_tools` exposes every tool of every enabled toolkit with its own schema, so the schema grows with each toolkit. We
use `meta` by default and leave `direct_tools` as a config choice for a small set where a direct call is worth the context. I did not
measure the token cost of either against a live session.

**Tools are chosen per person.** Nothing is enabled on a fresh install, and the catalog is Composio's, not a list kept in config.

## Open questions

- **Session lifetime.** The SDK reports no expiry for a session or its MCP credential. `sessionLifetimeSeconds` is our estimate, and the
  renewal depends on it. If Composio's real lifetime is shorter, the box's MCP calls fail before a renewal happens. Check it against the
  live service before relying on renewal.
- **Live path.** The tests run against a fake tool router. The real SDK calls (`sessions.create`, `sessions.use`, `session.toolkits`,
  `session.authorize`) are written against the SDK's type declarations (`@composio/core` 0.32.0) and have not been run against the service.
