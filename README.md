# agentbase

**Managed coding agents, from a YAML file to a live terminal chat.**

Describe an agent in a YAML file, apply it, and chat with it from your terminal. Every chat runs a real coding harness (Claude Code or Codex) inside its own cloud sandbox (E2B, Daytona, InstaBox or Freestyle). The control plane stays outside the sandbox: it stores agents, sessions, messages and events in Postgres, starts and pauses sandboxes, and streams everything the agent does back to you.

```
 agent.yaml ──► agentbase agent apply ──► versioned agent (SHA-256 id)
                                                 │
 terminal ──► agentbase chat ──► session API ──► Postgres (sessions, messages, events)
                                      ▲                    │
                                      │ SSE event stream   ▼
                                 worker ──► sandbox (E2B | Daytona | InstaBox | Freestyle)
                                              └─ harness: Claude Code | Codex
```

---

## Why it's built this way

- **The control plane never runs in the agent's box.** The sandbox holds the harness and nothing else of yours. The API, the worker and Postgres live outside it.
- **Agents are data.** A YAML spec is validated, canonicalized and hashed. The hash is the version id, so the same spec always gets the same id, and a running session keeps the version it started with.
- **Crashes lose nothing.** Each message is a turn that a stateless worker claims with a lease. If a worker dies mid-turn, another one finishes it. Events are stored before they are streamed, so a dropped connection resumes from the last event id.
- **Secrets stay out of the database.** Subscription tokens are sealed with AES-256-GCM under a server key. Secret values are never written into agent specs, and the spec scanner refuses values that look like real credentials.
- **Every choice is a small swap.** Sandbox providers and harnesses sit behind adapter interfaces. Adding one means writing one file and registering it.

## What you get

| | |
|---|---|
| **Agent specs** | One YAML file: harness, model, sandbox, instructions, MCP servers, permission rules, secrets, env. Every problem is reported at once, with its path. |
| **Versioned agents** | `agent apply` stores an immutable, content-hashed version per org. `agent list` shows what you have. |
| **Chat from a terminal** | `chat` opens a session, streams the agent's events live, and `stop` ends it. |
| **Four sandbox providers** | E2B, Daytona, InstaBox and Freestyle, each behind the same adapter. Idle sandboxes pause after a grace period and resume on the next message. |
| **Two harnesses** | Claude Code and Codex, run headless in a per-session folder. |
| **Accounts without an IdP** | Email and password signup, Argon2id hashing (OWASP minimum), hashed server-side sessions, and a browser handoff that gives the CLI its token. |
| **Machine access** | Organization API keys for scripts and CI, hashed at rest. |
| **Shared sandboxes** | Named, org-scoped sandboxes that several agents or sessions can use, with per-session folders. |

## Quick start

You need Node.js 22+ and a Postgres database.

```bash
# 1. Install
npm install

# 2. Configure (.env is loaded automatically by the npm scripts)
cat > .env <<'EOF'
DATABASE_URL=postgres://user:pass@localhost:5432/agentbase
AGENTBASE_SECRET_KEY=<output of: openssl rand -base64 32>
E2B_API_KEY=...            # any one or more sandbox provider keys
EOF

# 3. Create the schema, the first org and its API key
npm run bootstrap

# 4. Start the API and a worker
npm run serve              # session API on :3000
npm run proxy              # model proxy on :3001: sandboxes hold a placeholder, this holds the credential
npm run worker             # runs turns in sandboxes

# 5. Use the CLI
npm run cli -- login
npm run cli -- login claude            # connect a Claude subscription (optional)
npm run cli -- agent apply src/agent-spec/examples/support-triage.agent.yaml
npm run cli -- agent list
npm run cli -- chat support-triage
npm run cli -- stop <session-id>
```

The base sandbox image is defined in [`image/Dockerfile`](image/Dockerfile). Harness versions are pinned there. Its name is `agentbase-<12 hex of a hash of the RUN steps>`, so changing the Dockerfile gives a new image, and `npm run release-check` prints the name for each provider. A spec with its own `image` uses that image as it is and never triggers a build.

On InstaBox and Freestyle nobody imports anything. The first sandbox created on a connection whose account has no such snapshot builds it: a fresh builder runs the Dockerfile's RUN steps, the tools are checked, the snapshot is saved under that name and the builder is deleted. The session waits and shows "building the base image, a few minutes". Only one worker builds per connection and image (the others wait, and a build older than `AGENTBASE_IMAGE_BUILD_MINUTES` counts as dead). A failed build fails the turn with the provider's error and the image name. Snapshots are private to the key's account, so every connection builds its own once. The InstaBox key needs the `images:read` and `images:write` scopes. A Freestyle snapshot fixes its hardware at the platform's default size.

E2B and Daytona have no build step: publish the image to the provider yourself under the name `release-check` prints.

## Writing an agent

```yaml
agent:
  name: support-triage
  description: Triages inbound support tickets in Linear.

run:
  harness: claude-code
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

More examples live in [`src/agent-spec/examples/`](src/agent-spec/examples/).

## CLI reference

| Command | What it does |
|---|---|
| `login` | Browser handoff; stores a CLI token |
| `logout` | Revokes the CLI token |
| `login claude` | Connects a Claude subscription (sealed at rest, owner-only) |
| `agent apply <file>` | Validates a spec and stores a new immutable version |
| `agent list` | Lists the org's agents |
| `sandbox apply` / `sandbox list` / `sandbox delete` | Manages named, shared sandboxes |
| `chat <agent or session id>` | Opens or resumes a session and streams its events |
| `stop <session id>` | Ends the session; the sandbox is destroyed only when nothing else needs it |

## Session API

All routes take either a user session or an organization API key.

| Method | Route | Purpose |
|---|---|---|
| `POST` | `/agents` | Apply an agent spec |
| `GET` | `/agents` | List agents |
| `POST` | `/sessions` | Start a session with an agent |
| `GET` | `/sessions/:id` | Read a session and its state |
| `POST` | `/sessions/:id/messages` | Send a message (queues a turn) |
| `GET` | `/sessions/:id/events` | Stream events (SSE, resumable by event id) |
| `POST` | `/sessions/:id/stop` | Stop a session |
| `POST` | `/subscriptions` | Store a sealed harness subscription token |
| `POST` | `/login`, `/signup`, `/token`, `/logout` | Built-in auth and the CLI handoff |

Session states are `running`, `idle`, `stopped` and `failed`.

## How a turn runs

1. `POST /sessions/:id/messages` writes the message and a queued turn.
2. A worker claims the turn with a lease, gets or starts the sandbox for the agent's provider, and writes the sandbox row before the machine exists, so nothing is ever orphaned.
3. The harness runs headless in the session's folder. Its output is read from a log file by offset, and each line becomes an event stored in Postgres.
4. The API streams those events to the client. If the worker crashes, the lease expires and another worker resumes from the last stored offset.
5. When every session on a sandbox is idle past its grace period, the sandbox pauses. The next message resumes the same machine.

## Architecture

```
src/
├── agent-spec/   YAML schema, canonical form, SHA-256 version id, apply service, secret scanner
├── storage/      Postgres schema, typed store, bootstrap (orgs, keys, agents, sessions, events, users)
├── auth/         Argon2id passwords, hashed sessions, CLI handoff, login throttling
├── credentials/  AES-256-GCM vault for subscription tokens; run-credential choice and scrubbing
├── proxy/        Model proxy: swaps a turn's placeholder for the real credential and streams the provider's answer back
├── api/          Session API and SSE stream
├── worker/       Turn loop, leases, idle tracking, maintenance
├── sandbox/      E2B, Daytona, InstaBox and Freestyle adapters behind one interface
├── harness/      Claude Code and Codex adapters, output parser, spec checks
└── cli/          The `agentbase` command-line client
```

Design notes, decisions and open questions live in [`phases/`](phases/README.md). Each phase has a plan, one spec per unit and an `indexing/` folder of research.

## Configuration

| Variable | Used by | Purpose |
|---|---|---|
| `DATABASE_URL` | API, worker, bootstrap | Postgres connection string |
| `AGENTBASE_SECRET_KEY` | API, worker, proxy | Base64 of 32 random bytes; seals stored subscription tokens. Lose it and those tokens must be reconnected. |
| `AGENTBASE_IMAGE_BUILD_MINUTES`, `AGENTBASE_IMAGE_STEP_MINUTES`, `AGENTBASE_IMAGE_POLL_SECONDS`, `INSTABOX_BASE_TEMPLATE` | Worker | Base-image build: longest whole build before it counts as dead (30), longest single step (10), how often a waiting worker checks (15 s), and the InstaBox template the builder starts from (`universal`) |
| `AGENTBASE_MODEL_PROXY_URL` | Worker | The proxy's public address; sandboxes send model requests there |
| `AGENTBASE_SUBSCRIPTION_USERS` | Worker, proxy | Comma-separated user ids whose subscription may be routed through the proxy. Empty means nobody. |
| `AGENTBASE_ANTHROPIC_UPSTREAM`, `AGENTBASE_PROXY_MAX_IN_FLIGHT`, `AGENTBASE_PROXY_REQUEST_MS`, `AGENTBASE_PROXY_RETRY_AFTER_S` | Proxy | Provider address (default `https://api.anthropic.com`), requests in flight per credential (8), longest request (600000 ms), retry hint (1 s) |
| `PORT` | API, proxy | Defaults to `3000` (API) and `3001` (proxy) |
| `E2B_API_KEY`, `DAYTONA_API_KEY`, `INSTABOX_API_KEY`, `FREESTYLE_API_KEY` | Worker | A provider is enabled when its key is set |

## Scripts

```bash
npm run serve        # session API
npm run proxy        # model proxy
npm run worker       # turn worker
npm run cli -- ...   # the CLI
npm run bootstrap    # schema, first org and key
npm test             # node:test over src/**/*.test.ts
npm run typecheck    # tsc -p tsconfig.json
```

Stack: TypeScript on Node, Postgres via `pg`, `zod` for every input boundary, `yaml` for specs, and the provider SDKs for E2B, Daytona, InstaBox and Freestyle.

## Scope

**In v1:** signup and login, agent apply and list, named sandboxes, chat sessions with one agent, streamed events, stop, idle pause and resume, crash-safe turns.

**Not yet:** a web product, Slack and MCP-server surfaces, webhooks, files API, shell access into the sandbox, egress allowlists, SSO and MFA, email verification and password reset, audit logs, an LLM gateway with spend tracking, and self-hosted sandboxes. Several of these are listed as cuts in the phase docs.
