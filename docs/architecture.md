# Architecture

agentbase is a control plane for coding agents that run in sandboxes you own. It has one server process, a CLI, an ACP
adapter for editors, an optional desktop app, and a sandbox per machine at the provider of your choice.

```
 your computer                                             sandbox provider (your account)
┌──────────────────────────────────────────────┐          ┌──────────────────────────────────┐
│ agentbase CLI ─┐                             │          │ sandbox for machine "dev"        │
│ ACP adapter ───┼─HTTP──► agentbase serve     │  SDK /   │  ┌────────────────────────────┐  │
│ desktop app ───┘         ├─ API     :3000 ───┼──exec──► │  │ tmux: claude / codex / grok│  │
│                          │                   │──────────┼──│ git credential helper      │  │
│                          └─ SQLite + sealKey │ (opt.)   │  │ approval hook (headless)   │  │
│                                              │          │  └────────────────────────────┘  │
└──────────────────────────────────────────────┘          └──────────────────────────────────┘
```

## The server

`agentbase serve` ([`src/api/serve.ts`](../src/api/serve.ts)) starts the HTTP API in one Node process, over one SQLite
handle:

- **The API** ([`src/api/server.ts`](../src/api/server.ts)): machines, provider keys, agent logins, connections and agent
  sessions. Every call carries the bearer token from `config.json`. See [api.md](api.md).
Tools (Firecrawl, GitHub's API, and the rest) are not served here. They come from Composio, through one MCP server entry per
box; see [composio.md](composio.md).

The server is single-user: there are no accounts, and everything belongs to the one local user that `init` creates.

## Data

| Store | What it holds |
|---|---|
| `config.json` (0600) | The API token, the sealing key and settings ([configuration.md](configuration.md)). |
| `agentbase.db` (SQLite, [`src/storage/schema.sql`](../src/storage/schema.sql)) | Machines, provider keys, agent logins, connections, agent sessions, turns and their events, device tokens (hashed), enabled tools and each box's Composio session. |

Every secret in the database (provider keys, agent logins, forge and connector tokens) is sealed with AES-256-GCM under
`sealKey` ([`src/credentials/vault.ts`](../src/credentials/vault.ts)). Nothing returns a secret through the API.

## Registries

Every pluggable part is a folder plus one line in a registry. Shared code never names a provider, agent, forge or
client.

| Part | Registry | Folder per entry | Guide |
|---|---|---|---|
| Sandbox providers | `SANDBOX_LIST` in [`src/sandbox/index.ts`](../src/sandbox/index.ts) | `src/sandbox/<name>/` | [sandbox-providers.md](sandbox-providers.md) |
| Agents | `AGENT_LIST` in [`src/agents/registry.ts`](../src/agents/registry.ts) | `src/agents/<name>/` | [agents.md](agents.md) |
| Git forges | `gitProviders` in [`src/connectors/git/registry.ts`](../src/connectors/git/registry.ts) | `src/connectors/git/<name>.ts` | [connectors.md](connectors.md#adding-a-git-provider) |
| Connectors | `registry` in [`src/connectors/registry.ts`](../src/connectors/registry.ts) | `src/connectors/<name>/` | [connectors.md](connectors.md#adding-a-git-connector) |
| ACP client profiles | `profiles` in [`src/acp/profiles/index.ts`](../src/acp/profiles/index.ts) | `src/acp/profiles/<id>.ts` | [acp.md](acp.md#adding-a-client) |
| ADEs (paired apps and terminal apps) | `ADES` in [`src/ades/registry.ts`](../src/ades/registry.ts) | `src/ades/<name>/` | [acp.md](acp.md#ades) |

The API lists these registries (`GET /sandbox-providers`, `GET /agents`, `GET /connectors`, `GET /ades`), so the
CLI and the desktop app keep no copy of their own.

## Machines and sandboxes

A **machine** is a named record: a provider, a size, an idle timeout, an optional image, and the provider key it uses
([`src/sandbox/record.ts`](../src/sandbox/record.ts)). Its sandbox is created when the first session needs it and is tagged
with the machine id, so the server can find it again at the provider.

Each provider supplies a small **driver** (create, suspend, resume, destroy, list, exec, and optionally a pty, ssh
credentials and published ports). The **sandbox adapter** ([`src/sandbox/adapter.ts`](../src/sandbox/adapter.ts)) builds
everything else on top of `exec`: starting a detached process, reading its log from a byte offset, killing it. So a new
provider is one driver.

**The base image.** Every sandbox runs the image described by [`image/Dockerfile`](../image/Dockerfile): Node 22, git,
tmux and the pinned agent CLIs. Its name is `agentbase-<hash of its RUN steps>`, so changing a step makes a new image.
The first time a provider account needs it, the server builds it there (an E2B template, a Daytona snapshot, or the RUN
steps on the others), once, with a lock so concurrent sessions wait for one build
([`src/sandbox/provision.ts`](../src/sandbox/provision.ts)).

**Idle and pause.** The server pauses a machine's sandbox once nothing has used it for its idle timeout, the same way on
every provider ([`src/session/idle.ts`](../src/session/idle.ts)). Every `timeouts.idleCheckSeconds` it reads each running
sandbox: its tmux sessions (attached clients, last output) and each paired ADE's idle probe (busy, and its event counter).
A running turn, a session start or pairing under way, a change in any of those, an attached terminal or an ADE that says
busy keeps the sandbox up. An attached terminal or a busy ADE that has not changed for `sandbox.busyStaleMinutes` no
longer counts, so a terminal left open or a run an ADE left marked active does not keep it up for good. A paused sandbox
keeps its disk, and the next session, turn, pairing or `resume` starts that same sandbox again. Each provider also gets
its own timer and a hard lifetime (`timeouts.safetyNetMinutes`) so a sandbox left behind while the server is down still stops.

## Interactive sessions

`agentbase claude dev` ([`src/session/interactive.ts`](../src/session/interactive.ts)):

1. The server makes sure the machine's sandbox runs, and prepares the session's working directory
   ([`src/session/workspace.ts`](../src/session/workspace.ts)): with `--repo`, one clone per sandbox and a git worktree
   per session on its own branch; without, an empty directory.
2. It opens the stored agent login and writes it into the session's own config directory in the sandbox
   ([`src/agents/login.ts`](../src/agents/login.ts)). The login never goes back to the CLI.
3. It places the git credential helper and token cache for your connected forges, and the box's one MCP entry for your
   enabled tools, in the agent's own config ([`src/session/launch.ts`](../src/session/launch.ts)). Before any of that, it
   checks that every enabled tool is connected, and returns the link for any that is not ([`src/composio/box.ts`](../src/composio/box.ts)).
4. It returns the command to run: the agent in a named `tmux` session.
5. The CLI attaches its terminal ([`src/session/terminal.ts`](../src/session/terminal.ts)). Providers with a pty API (E2B,
   Daytona, boxd) get a websocket the server relays; InstaBox gets short-lived SSH credentials for a key the CLI generates
   for that attempt. A dropped connection reattaches to the same tmux session.
6. When the session ends, the server reads back the login the agent may have refreshed and stores it, so the next
   session starts with a current token.

## Headless sessions (ACP)

An editor runs `agentbase acp --machine dev` as a local subprocess and speaks ACP (JSON-RPC over stdio) to it. The
adapter ([`src/acp/`](../src/acp/)) turns ACP calls into API calls:

- `session/new` creates an agent session (`POST /agent-sessions`). The local project travels with it: a commit already on
  origin is cloned from origin, any other commit is sent as a git bundle, and uncommitted changes go as a patch on it,
  minus secret-named files
  (`.env*`, `*.pem`, `id_*`, `*.key`, `credentials*`) and files whose changes look like a credential.
- Each prompt is a **turn** ([`src/agent/turns.ts`](../src/agent/turns.ts)): a headless run of the agent in the sandbox. A
  pump in the server reads the run's log by offset, normalizes each line into events, and stores events and the new
  offset in one transaction. `GET /agent-sessions/:id/events` streams them (SSE), resuming after any event number, so a server
  restart or a dropped stream loses nothing.
- **Approvals.** A tool call the session's permission mode does not allow goes to a hook in the sandbox
  ([`src/agent/approval-hook.ts`](../src/agent/approval-hook.ts)), which writes a request and waits. The server sees it, the
  adapter asks the editor, and the answer is written back. No answer by `timeouts.approvalSeconds` is a deny.

Headless turns are implemented for Claude Code. Codex and Grok run as interactive sessions.

## Connectors and tools

- **Git forges** (GitHub, GitLab, Bitbucket): the sealed token is opened at launch and written to an owner-only token
  cache in the sandbox, read by a git credential helper ([`src/connectors/git/sandbox.ts`](../src/connectors/git/sandbox.ts)).
  A `gh` wrapper reads the same cache. Details: [connectors.md](connectors.md).
- **Tools** (everything else): Composio. The box gets one MCP server entry, with a session credential that expires; the
  control plane renews it. Details: [composio.md](composio.md).

## Desktop app

[`apps/desktop`](../apps/desktop) is a Tauri app over the same API. It reads `config.json` from the same data directory
and lists providers, agents, forges and ADEs from the server. [`apps/ade`](../apps/ade) opens a terminal ADE in a machine's
terminal from this computer; it reads the same registry.

## Security model

agentbase is built for one person on their own computer.

- **The API listens on 127.0.0.1** by default and every call needs the bearer token in `config.json`, which must be
  mode 0600. A 401 never says which part was wrong. Treat the token like an SSH key.
- **Secrets are sealed at rest** with AES-256-GCM under `sealKey`. The API never returns a stored secret; the CLI reads
  agent logins from local files and sends them once.
- **The sandbox is the trust boundary.** Whatever the agent can do in its sandbox, it can do: it can read the agent
  login and forge tokens placed there. Use tokens with the narrowest scope that works (for example a fine-grained
  GitHub token limited to the repositories you need).
- **The Composio API key stays in the control plane.** It is read from `COMPOSIO_API_KEY` in the control plane's
  environment. A box gets only its session's MCP URL and the headers that carry the session's credential.
- **Uncommitted local files are filtered** before they reach a sandbox: secret-named files and changes that look like
  credentials are left out, and the client is told which.
- **Approvals are a convenience, not a sandbox.** An agent that can write files in its sandbox can write its own
  approval answer; the isolation comes from the sandbox.
- **Device tokens** are shown once and stored as SHA-256 hashes.

Report vulnerabilities as described in [SECURITY.md](../SECURITY.md).
