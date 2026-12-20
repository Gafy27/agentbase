# agentbase cloud: production specification

Status: draft for review. Supersedes the milestones in `PLAN.md`. Nothing here is built yet.

## 1. Goal

Run agentbase as a hosted service that people reach from the CLI, the desktop app and other agents, exactly as they
use the local version today. The service must be production-grade and must not depend on any one hosting account:
Cloudflare is the first deployment target, and no account IDs, domains, secrets or URLs live in the source.

## 2. Decisions

| Area | Decision |
|---|---|
| Hosting | Cloudflare Workers, Durable Objects (SQLite) for state, Workers Paid plan for production |
| Sign-in | WorkOS AuthKit (OIDC). GitHub is enabled as a sign-in method inside WorkOS |
| Scope | Full feature set: all eight sandbox providers, Composio tools, git forges, T3/Orca pairing, device daemon |
| Clients | CLI and desktop app connect to either this computer or the cloud, chosen by a server URL and a token |
| Local mode | Kept. The Node server still runs on the owner's machine with the same API |
| Agents | Use the CLI from a shell, with a per-agent token. An `agentbase run` command runs one prompt and streams the result |
| Tenancy | Single-person accounts only. No sharing of machines, keys or sessions between users, and no teams or organizations |
| Sandboxes | E2B, Daytona, InstaBox, Freestyle, Agent37, boxd, Boat and Vercel Sandbox, each one driver under `src/sandbox/` |

## 3. Architecture

```
 CLI ──┐                              ┌──────────── control plane ────────────┐
 desktop ──┼── HTTPS + bearer token ──►│ API (routes shared with local mode)   │
 agents (shell, CLI) ──┘              │ auth: WorkOS sessions and API tokens  │
                                       │ state: one store per user             │
                                       │ jobs: alarms for pumps, idle, sweeps  │
                                       └──────┬──────────────────┬─────────────┘
                                              │ provider drivers  │ WorkOS, Composio, forges
                                              ▼                   ▼
                              sandbox provider (user's key)   external services
```

**Portability rule.** The control plane is written against four interfaces, and only adapters know the host:

| Interface | Cloudflare adapter | Local adapter |
|---|---|---|
| `Store` (SQL, transactions) | Durable Object SQLite | `node:sqlite` |
| `Blobs` (large logs, bundles) | R2 | local files |
| `Jobs` (timers, pumps) | Durable Object alarms | `setInterval` |
| `Sockets` (terminal relay) | Hibernatable WebSockets | `ws` |

The routes, schemas and business logic import only these interfaces. Nothing in them names a Cloudflare type.

**No hardcoded deployment.** `wrangler.jsonc` holds only the Worker's name and bindings. The account, custom domain,
routes, KV/R2 names and secrets come from `wrangler` environments (`production`, `staging`) and from the Cloudflare
dashboard. The WorkOS client ID, redirect URIs and provider keys are settings, not code.

## 4. Accounts and authentication

- **Human users** sign in with WorkOS AuthKit. The web flow redirects through `/auth/login` and `/auth/callback`.
  The CLI and desktop use the OAuth authorization-code flow with PKCE. The CLI receives the code on a loopback
  address (`127.0.0.1`), and the desktop app on its own redirect.
- **Our tokens.** After sign-in, the control plane issues its own tokens. A **session token** (short-lived, for the CLI
  and desktop) and **API tokens** (long-lived, for agents). Both are stored hashed (SHA-256) with a scope list, a name,
  a last-used time and an expiry. Tokens can be revoked from the API or the CLI.
- **Scopes.** `machines:read`, `machines:write`, `sessions:write`, `providers:write`, `connections:write`, `admin`.
  An agent token gets only the scopes its owner chose.
- **Tenancy.** Each user has their own Durable Object. Every table keeps `user_id`, as the current schema already does.
  A request for another user's record returns 404, not 403.
- **Sign-out and deletion.** Revoking the WorkOS session ends the session tokens. Deleting an account removes its
  Durable Object data and provider keys, and asks the sandbox providers to destroy its sandboxes.

## 5. Secrets

- Every stored secret (provider keys, agent logins, forge tokens, Composio keys) is sealed with AES-256-GCM under the
  vault key, using the layout in `src/credentials/vault.ts`. Existing sealed data from local installs must open
  unchanged, so migration is a copy, not a re-encrypt.
- The vault key is a Worker secret (`VAULT_KEY`), never in config files. Rotation: a new key id is stored beside each
  sealed value, and a background job re-seals values under the new key. Both keys work during rotation.
- The API never returns a stored secret. The CLI reads agent logins from local files and sends them once.
- Secrets never reach logs. Log lines are scrubbed for known secret shapes before they are stored.

## 6. Sandboxes

Every provider implements the existing driver contract: create, suspend, resume, destroy, list, exec, and optional
pty, SSH credentials and published ports.

| Provider | Driver status | Workers notes |
|---|---|---|
| E2B | Lifecycle verified on Workers (see `cloud-spike`) | Needs `nodejs_compat` |
| Agent37 | Own fetch client | Expected to be direct |
| Vercel Sandbox | SDK | To verify |
| Freestyle | SDK | To verify |
| InstaBox | SDK, SSH credentials per attempt | To verify; the SSH key is generated per attempt |
| boxd | SDK | To verify |
| Boat | SDK | To verify |
| Daytona | SDK, imports `node:fs` | Needs changes before it runs on Workers |

Each driver is accepted only when a live test passes on the deployed Worker: create, exec, pause, resume, exec, kill,
and the sandbox is gone from the provider afterwards. A provider that cannot pass is not offered in the cloud.

## 7. Sessions, turns and terminals

- **Machine.** A named record with a provider, size, idle timeout and optional image. Its sandbox is created on first use.
- **Interactive sessions** (`agentbase claude <machine>`): the Worker opens the provider's pty websocket and relays it
  to the CLI over a hibernatable WebSocket. A dropped connection reattaches to the same tmux session.
- **Headless turns** (ACP and `agentbase run`): each prompt is a turn. A Durable Object alarm reads the run's log by
  offset every few seconds, stores the events and the new offset in one transaction, and goes back to sleep. Events
  stream to clients over SSE and resume after the last event id.
- **Approvals.** A tool call outside the session's policy waits for an answer from the client. No answer within the
  timeout is a deny.
- **Idle.** A sandbox pauses when nothing has used it for its idle timeout. The check runs on an alarm, not a timer.

## 8. Agents

- **CLI from a shell.** Agents run `agentbase` with `AGENTBASE_URL` and `AGENTBASE_TOKEN` set. The CLI reads both, so
  it works the same in the cloud as locally.
- **`agentbase run <machine> <agent> "<prompt>"`.** Starts a session if needed, sends one turn, streams events to
  stdout as JSON lines, and exits 0 when the turn is done, 1 otherwise. `--json` gives the final result only.
- **Interactive commands** (`claude`, `codex`, `grok` without `run`) stay for humans. Agents are told to use `run`.

## 9. Clients

- **CLI.** `agentbase login` runs the PKCE sign-in, stores the session token in the data directory, and selects a
  server with `agentbase server add|use <url>`. `AGENTBASE_URL` and `AGENTBASE_TOKEN` override the stored setting.
- **Desktop app.** The Tauri shell reads its server URL from the same setting, so the server address is no longer fixed
  to `127.0.0.1:3000`. Sign-in opens the browser and returns through a custom redirect.
- **Local server.** `agentbase serve` is unchanged for the owner's machine. Its API is the same as the cloud API.

## 10. Integrations

- **Composio tools.** One MCP entry per sandbox, with a session credential that expires and is renewed by the control
  plane. The Composio key stays in the Worker.
- **Git forges.** GitHub, GitLab and Bitbucket tokens are sealed and written to an owner-only cache in the sandbox.
- **T3 Code and Orca.** Pairing through the relay, as today.
- **Device daemon.** A device token is hashed; the daemon connects outbound to the Worker.

## 11. Operations

- **Limits.** Per-user quotas on machines, concurrent sessions and provider spend. Per-IP and per-token rate limits.
- **Logs.** Structured JSON logs without secrets. Errors carry a request id, returned to the client.
- **Environments.** `staging` and `production`, each with its own WorkOS environment, Durable Object namespace and secrets.
- **Backups.** Durable Object state exported on a schedule to object storage, with a restore script tested before launch.
- **Plan limits.** The free plan's 10 ms CPU and 50-subrequest limits are not enough for turns. Production uses the
  Workers Paid plan. The load test must show each request stays within the paid limits.
- **Compliance basics.** A privacy notice, data deletion on request, and no provider keys logged or shared between users.

## 12. Migration

- Local data (`agentbase.db`, `config.json`) can be imported with `agentbase cloud import`. It copies machines,
  connections and sealed secrets, and asks for the vault key once.
- Existing local installs keep working unchanged.

## 13. Phases and acceptance

1. **Accounts.** WorkOS sign-in, session and API tokens, scopes, deletion. *Accepted when* a new user signs in on the CLI,
   the desktop and the web, and a token with `machines:read` cannot create a machine.
2. **Core API.** Machines, providers, connections, connectors, sandbox providers, subscriptions. *Accepted when* the
   CLI's machine and provider commands pass the existing CLI tests against the staging Worker.
3. **Clients.** `agentbase login`, `server` commands, the desktop server setting. *Accepted when* the desktop lists
   machines from the cloud and from the local server.
4. **Sessions.** Headless turns with the alarm pump, SSE events, `agentbase run`. *Accepted when* an agent in a shell
   runs one prompt on E2B and gets the result, and the sandbox pauses afterwards.
5. **Terminals and approvals.** Relayed pty for `agentbase claude`, approvals. *Accepted when* an interactive session
   survives a dropped connection.
6. **Providers.** Each sandbox provider in order of difficulty (Agent37, Vercel, Freestyle, boxd, Boat, InstaBox,
   Daytona). *Accepted per provider* when its live lifecycle test passes on the deployed Worker.
7. **Integrations.** Composio, git forges, T3/Orca, device daemon. *Accepted when* each passes its existing tests.
8. **Production.** Quotas, rate limits, backups tested by restore, load test on the paid plan. *Accepted when* the
   load test and restore pass and the staging and production environments are separate.

## 14. Open questions

- Pricing and quotas per user. The spec assumes the owner pays for sandboxes and the account pays for the Worker.
- Which WorkOS features beyond sign-in are wanted (organizations, SSO for teams).
- Retention for logs and events.
