# agentbase

**Managed coding agents, from a YAML file to a live terminal chat.**

Make a bot from a name, a harness and a model, and chat with it from your terminal. Every chat runs a real coding harness (Claude Code or Codex) inside its own cloud sandbox (E2B, Daytona, InstaBox, Freestyle, Agent37, boxd, Boat or Vercel). The control plane stays outside the sandbox: it stores agents, sessions, messages and events in a local SQLite file, starts and pauses sandboxes, and streams everything the agent does back to you.

```
 agentbase bot create <name> --harness claude-code --model <id>
                                                 │
 terminal ──► agentbase chat ──► session API ──► SQLite (sessions, messages, events)
                                      ▲                    │
                                      │ SSE event stream   ▼
                                 worker ──► sandbox (E2B | Daytona | InstaBox | Freestyle | Agent37 | boxd | Boat | Vercel)
                                              └─ harness: Claude Code | Codex
```

---

## Why it's built this way

- **The control plane never runs in the agent's box.** The sandbox holds the harness and nothing else of yours. The API and its database live outside it.
- **Agents are data.** A YAML spec is validated, canonicalized and hashed. The hash is the version id, so the same spec always gets the same id, and a running session keeps the version it started with.
- **Crashes lose nothing.** Each message is a turn that a stateless worker claims with a lease. If a worker dies mid-turn, another one finishes it. Events are stored before they are streamed, so a dropped connection resumes from the last event id.
- **Secrets stay out of the database.** Subscription tokens are sealed with AES-256-GCM under a server key. Secret values are never written into agent specs, and the spec scanner refuses values that look like real credentials.
- **Every choice is a small swap.** Sandbox providers and harnesses sit behind adapter interfaces. Adding one means writing one file and registering it.

## What you get

| | |
|---|---|
| **Agent specs** | One YAML file: harness, model, sandbox, instructions, MCP servers, permission rules, secrets, env. Every problem is reported at once, with its path. |
| **Bots** | `bot create` makes a bot from a name, a harness and a model, with no instructions and no YAML. A bot uses the connections its sender has, and has one session, made by its first chat. `bot list` and `bot edit` show and change it. |
| **Chat from a terminal** | `chat` opens a session, streams the agent's events live, and `stop` ends it. |
| **Eight sandbox providers** | E2B, Daytona, InstaBox, Freestyle, Agent37, boxd, Boat and Vercel Sandbox, each behind the same adapter. Idle sandboxes pause after a grace period and resume on the next message. |
| **Two harnesses** | Claude Code and Codex, run headless in a per-session folder. |
| **Accounts** | Email and password signup, or Log in with Google (verified email, no password stored), Argon2id hashing (OWASP minimum), hashed server-side sessions, and a browser handoff that gives the CLI its token. |
| **Machine access** | Organization API keys for scripts and CI, hashed at rest. |
| **Shared sandboxes** | Named, org-scoped sandboxes that several agents or sessions can use, with per-session folders. |

## Quick start

Install on the computer that will run agents (Linux with systemd, or macOS). You need Node.js 22.18+ and npm.

```bash
sh install.sh .     # from this repo; once the package is published, plain `sh install.sh` works
```

The installer installs the `agentbase` command globally, creates the local token, sealing key and database on first run, and starts the server as a user service that comes back at login. There is nothing to configure.

The one step that is yours: a sandbox provider key, which is added to your own provider account.

```bash
agentbase provider add e2b        # or daytona, instabox, freestyle, agent37, boxd, boat, vercel; the key is asked for, hidden (vercel asks for its team ID, project ID and token)
```

The sandbox image is built automatically the first time a sandbox is created with that key.

For how to use it day to day, see [docs/guide.md](docs/guide.md).

### Developing on the repo

```bash
npm install
npm run init      # the same first-run setup, from the source tree
npm start         # the server, from the source tree
npm test
```

## Writing an agent

```yaml
agent:
  name: support-triage
  description: Triages inbound support tickets in Linear.

run:
  agent: claude-code
  model:
    id: claude-sonnet-5-5

sandbox:
  provider: e2b
  cpu: 2
  memory_gib: 4

instructions:
  - name: core
    content:
      text: |
        You triage support tickets. For each ticket, read the linked issue,
        label it by area and priority, and write one sentence explaining why.
        Never close a ticket.

mcp_servers:
  - name: linear
    transport: http
    url: https://mcp.linear.app/mcp
    headers:
      Authorization: "Bearer ${LINEAR_TOKEN}"

permissions:
  allow:
    - tool: read
    - tool: grep
  deny:
    - tool: bash
      match: "rm -rf *"

secrets:
  - name: LINEAR_TOKEN
    description: Linear API key for the triage bot
    used_by: [mcp_servers/linear]

env:
  TRIAGE_QUEUE: support
```

Secret *values* are never in the file. A secret is declared, and the operator puts its value into the secret manager. Real-looking credentials in the spec are rejected at apply time, and the error names the kind of secret without echoing it.

## CLI reference

Install the `agentbase` command, with its dependencies, pointed at the hosted API (no setup needed):

```
sh install.sh                                           # from this repo; see Quick start
```

`install.sh` takes a package to install (`sh install.sh <tarball or package>`), so a published tarball works the same way.

| Command | What it does |
|---|---|
| `login` | Browser handoff; stores a CLI token |
| `logout` | Revokes the CLI token |
| `login claude` / `login codex` | Connects that agent's login from this computer (sealed at rest, owner-only) |
| `bot create <name> --harness <h> --model <id>` | Makes a bot for you. Harness and model are both required, and the model must run on the harness |
| `bot list` | Lists your bots, and whether each has started its chat |
| `bot edit <name> --harness <h> --model <id>` | Changes a bot's harness and model. Its chat uses them from the next turn |
| `models` | Lists the models a session may use; the default is marked |
| `default-provider [provider \| --clear]` | Shows, sets or clears the org's default sandbox provider. An owner or admin sets it |
| `sandbox apply` / `sandbox list` / `sandbox delete` | Manages named, shared sandboxes |
| `chat [bot or session id] [--sandbox id] [--model id]` | Opens or resumes a session and streams its events. A bot's chat is its one session; a model is set on the bot, not on a message. A new session takes the sandbox and model named, else the org's defaults. On a terminal the prompt sits at the bottom and each message goes up with the answer below it; `--plain` (or a pipe) keeps the line reader. In the chat, `/model` shows or sets the session's model |
| `connect github` | Asks for a GitHub personal access token, typed hidden, and saves it sealed. The sandbox gets the token; nothing else is kept |
| `connect firecrawl [--org]` | Adds a Firecrawl API key, entered hidden and sealed |
| `connect list` | Lists the person's connections and the org's, with broken ones marked |
| `disconnect <github\|firecrawl> [--org] [--account login]` | Removes a connection. The token is not revoked here: revoke it in GitHub if you want it gone |
| `stop <session id>` | Ends the session; the sandbox is destroyed only when nothing else needs it |
| `daemon --token <token>` | Runs on a computer that is a device: serves its commands until stopped (see Device sandboxes) |

## Device sandboxes

A computer you already have can be a sandbox provider, `device` (P16.1). Add it, then run the daemon on that computer:

```
agentbase provider add device <name>      # prints the device's token once
agentbase daemon --token <token>          # on that computer; needs the API address it was installed for
```

The computer needs `sh`, `git`, `node` and the harness (`claude`) on its `PATH`, and the daemon's user must be able to reach the API. It holds no model login: sessions get a placeholder and the proxy address, as on any provider. This is not isolation: the harness runs as the daemon's user with that user's files and network. Run the daemon as a dedicated OS user. Each machine lives in `~/.agentbase/machines/<id>`, which is its `HOME`. A device that does not answer in time fails the message with `device <name> is offline`, and the session stays usable.

For the one-line install, the step-by-step setup, and the error table, see [docs/device-sandboxes.md](docs/device-sandboxes.md).

## Agent session API

All routes take the local token (`Authorization: Bearer`). Agent sessions are driven by the ACP adapter (`agentbase acp`, docs/acp-integration.md); a turn is one headless Claude Code run in the session's sandbox.

| Method | Route | Purpose |
|---|---|---|
| `POST` | `/agent-sessions` | Start a session on a machine: `{machine, repo?, model?}`. Returns `{id, machine: {name, kind, state}}` |
| `POST` | `/agent-sessions/:id/turns` | Queue a turn: `{text}`. Returns `202 {turn, state}`. `409` while a turn of the session is running |
| `GET` | `/agent-sessions/:id/events?after=<id>` | Stream events as SSE (`id`, `event` and `data` per frame). Resume with the last `id` you read. The stream ends when no turn runs |
| `POST` | `/agent-sessions/:id/cancel` | Kill the running turn's process; its last event is `turn_end` with reason `cancelled` |
| `POST` | `/agent-sessions/:id/end` | Cancel any running turn, read back the Claude login, release the session's connector placeholders |
| `GET` | `/machines` | Each machine with `state` (`ready` while its sandbox runs, else `suspended`) and `kind` (`sandbox` or `device`) |

Events: `status`, `text`, `thinking`, `tool_start`, `tool_end`, `plan`, `turn_end`, `error`. `approval_request` is reserved for permissions (P21.4). The kinds, reasons and tool kinds are the zod enums in `src/agent/events.ts`.

## How a turn runs

1. `POST /agent-sessions/:id/turns` stores the turn as `running` (one per session) and returns at once.
2. A background pump places the login, the workspace and the prompt file in the sandbox, then starts `claude -p --output-format stream-json` detached. The prompt is read from its file, not the command line. The second turn of a session resumes its conversation.
3. The pump reads the process log by byte offset. Each complete line becomes events, and the events and the new offset are stored in one transaction before the stream can send them.
4. A provider timeout does not end the turn: the pump waits, then resumes from the stored offset. After a few failed polls the stream reports `provider_unreachable`, and `provider_back` when polls succeed again.
5. A turn ends with its result (`turn_end`), a cancel, or a failure (`error`). A sandbox the provider has removed is a failed turn with code `sandbox_gone`.

## Architecture

```
src/
├── serve/        The one process: session API and connector gateway, over one SQLite handle
├── api/          Session API and SSE stream
├── gateway/      Connector registry, the tool gateway and its secret scanner
├── storage/      SQLite schema (schema.sql), typed store, entities
├── credentials/  AES-256-GCM vault for subscription tokens; secret scanner
├── agents/       The agent provider interface (agent.ts), the registry, and one folder per agent:
│                 claude-code/, codex/ and grok/ (adapter, login, templates). Adding one: a folder, and one line in registry.ts.
│                 Login custody, the model proxy and seeds are shared
├── session/      Session launch, workspaces, interactive terminals
├── sandbox/      E2B, Daytona, InstaBox, Freestyle, Agent37, boxd, Boat and Vercel adapters behind one interface
├── connectors/   GitHub, Bitbucket, Firecrawl and MCP connector definitions
├── cli/          The `agentbase` command-line client
└── config.ts     The one config, read from ~/.agentbase/config.json
```

Design notes, decisions and open questions live in [`phases/`](phases/README.md). Each phase has a plan, one spec per unit and an `indexing/` folder of research.

## Configuration

There are no environment variables. Everything is in `~/.agentbase/config.json`, which `npm run init` writes with mode 0600:

| Field | Purpose |
|---|---|
| `token` | The local token the CLI sends to the API. Generated by `init` |
| `sealKey` | Seals stored secrets (subscription tokens, connection keys). Generated by `init`. Losing it means reconnecting those secrets |
| `dataDir`, `dbFile` | Where the data and the SQLite database live (default `~/.agentbase`, `agentbase.db` in it) |
| `host`, `port`, `gatewayPort` | Listen address: API on `127.0.0.1:3000`, gateway on `127.0.0.1:3001` |
| `connectors` | Connector addresses; the defaults are the gateway's own hosts |
| `models` | The models a session may use |
| `timeouts`, `limits`, `ssrf` | Build, proxy and request limits, and the hosts the SSRF guard refuses |

Sandbox provider keys and connections are added through the CLI (`provider add`, `connect`), not the config file.

## Scripts

```bash
npm install          # dependencies
npm run init         # create ~/.agentbase (config and database); runs once
npm start            # API and connector gateway
npm run cli -- ...   # the agentbase CLI
npm run cli claude   # Claude Code in a machine (codex: npm run cli codex)
npm test             # node:test over src/**/*.test.ts
npm run typecheck    # tsc -p tsconfig.json
```

Stack: TypeScript on Node 22.5+, SQLite through `node:sqlite`, `zod` for every input boundary, `yaml` for specs, and the provider SDKs for E2B, Daytona, InstaBox, Freestyle, boxd, Boat and Vercel Sandbox (Agent37 has no SDK; its API client is in src/sandbox/agent37/client.ts).

## Scope

**In v1:** signup and login, bots (make, list, edit), named sandboxes, chat sessions with or without a bot, a per-session model, streamed events, stop, idle pause and resume, crash-safe turns.

**Not yet:** a web product, Slack and MCP-server surfaces, webhooks, files API, shell access into the sandbox, egress allowlists, SSO and MFA, email verification and password reset, audit logs, an LLM gateway with spend tracking, and self-hosted sandboxes. Several of these are listed as cuts in the phase docs.
