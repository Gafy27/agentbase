# Phase 20 — Single user, SQLite, and deletion

**Objective:** agentbase runs for one person on their own computer: one process, one SQLite file, every row owned by that user. Orgs, memberships, invites, sign-up, passwords, Postgres and every path that existed only to serve several people are deleted, not ported. Zod validates every config value and every row read from the file, and no literal value (host, port, path, limit, model id) appears outside the one config schema.

**Status:** draft (pass 2, 2026-12-13). Pass 2 makes the interactive path the default (D7, D8) and lists the chat-path deletions. Design only, not reviewed. Builds on [Phase 19](../phase-19/README.md), which sets the single-user, no-accounts direction and names SQLite. Open: Q1–Q6. Blockers: none yet.

## Decisions

- **D1 — One user.** The store has one user row, created by `init`. Every table that held an `org_id` now holds a `user_id`, and every query filters on it. There is no login: the local process is the user.
- **D2 — SQLite through `node:sqlite`.** No `pg`, no `@types/pg`, no `@electric-sql/pglite`. The schema is `src/storage/schema.sql`, rewritten in this phase (see "Schema" below). Tests open a temporary file, not PGlite.
- **D3 — Zod at every boundary.** Config, CLI arguments, request bodies and each row read from SQLite pass through a zod schema. A value with no schema is not read.
- **D4 — No hardcoded values.** Every default (port, file path, timeout, retry count, lease length, model list) lives in one zod config schema with its default. A number or string literal in a code path is a review failure.
- **D5 — One process.** The API and the worker run in one process, started by `src/serve/main.ts`. The separate `api` and `worker` entry points, the proxy process and the device daemon are deleted with their code.
- **D6 — Delete before adding.** Each module is either kept as is, simplified in place, or deleted. Nothing new is added to replace a deleted feature in this phase.
- **D7 — The interactive path is the default.** `agentbase claude` starts the harness's own terminal UI in the machine and attaches the terminal to it (Phase 19, P19.5). The harness keeps its transcript in its own files (`~/.claude`), and `--continue` resumes from them. So the app stores no session, message, event or turn. The turn path (a queued message, a worker turn, a parsed event stream, a chat log) is deleted with the rest of the chat machinery.
- **D8 — What the app keeps per run.** One machine record: name, provider, sandbox id, connection, and the harness session id that `--continue` needs. Nothing else about a run is stored (Phase 19, P19.5 D3).

## Deletion review

Sizes are lines of TypeScript as of this pass.

| Area | Lines | Decision | Why |
|------|------:|----------|-----|
| `src/auth/` (passwords, Google sign-in, login routes, login throttle, invite codes) | 777 | **Delete.** The local process is the user (D1). | No accounts (Phase 19). Google sign-in is the only outside identity, and it has no use without accounts. |
| Org and membership code in `src/storage/store.ts` and `src/api/server.ts` | ~340 (org-scoped queries, org keys, memberships, invites, audit log) | **Delete**, then rewrite the rest against `user_id`. | D1. |
| `src/storage/bootstrap.ts` (operator org creation) | 34 | **Delete.** Replaced by `init`, which creates the user row. | No operator role. |
| `src/api/members.test.ts`, `src/api/install.test.ts`, org parts of other tests | 224+ | **Delete** the members tests. Rewrite the others against `user_id`. | Memberships are gone. |
| `src/api/device.ts`, `src/storage/devices.ts`, `src/cli/daemon.ts`, `device_commands` table | 142 | **Delete.** | A device is a Postgres command queue for several machines. A user's own computer is a machine in Phase 19 (P19.7). |
| `src/proxy/` (separate proxy process and its entry point) | 273 | **Simplify.** Keep the gateway logic, delete the separate process and its entry point. | D5. Phase 19's proxy runs in the one process. |
| `src/worker/main.ts`, `src/api/main.ts` | ~70 | **Delete.** `src/serve/main.ts` (added in this pass) is the only entry point. | D5. |
| `src/memory/` (tsvector recall, epoch rotation, endpoint) | 756 | **Delete.** | Recall used Postgres full-text search, and epochs rotate a turn's context. The harness owns its context under D7. |
| Chat turn path: `src/worker/turn.ts`, `queue.ts`, `worker.ts`, `gateway.ts`, `turn-command.snapshot.txt` | 234 + 113 + 67 + 77 + snapshot | **Delete.** | A queued message run by a worker, with a lease, a parsed event stream and a turn command. D7 replaces it with an attached terminal. |
| Turn-only session code: `src/session/start.ts`, `bots.ts`, `resolve.ts`; `src/session/launch.ts` where it builds a turn command | part of 1009 | **Delete.** Keep only what builds the interactive launch command (`interactive.ts`). | Bots and turns are the chat path. |
| Chat tables: `sessions`, `messages`, `events`, `conversations`, `notes`, `bots`, `model_tokens`, `model_usage`, `connector_usage` | — | **Delete** (schema, below). | D7 and D8. Usage counts, if wanted later, come from the proxy. |
| Chat CLI: `src/cli/chat.ts`, `tui.ts`, `panes.ts`, `pane-screen.ts`, `render.ts`, `sessions.ts` | part of 3219 | **Delete.** Keep `claude` (attach) and `machines`. | D7: the harness's UI is the chat. |
| `src/connectors/github/` | ~500 | **Q2.** | A GitHub App needs a public host and an operator-run App. Phase 19 has no relay, so the App flow does not work for a single local user without one. |
| `src/connectors/firecrawl/`, `src/connectors/mcp/` | ~300 | **Keep**, simplified to user scope. | Each is one connection holding one sealed key or token, and both work with no server. |
| `src/gateway/` (definitions, registry, SSRF guard, relay) | 1163 | **Keep.** Remove org-scoped checks. | The SSRF guard protects a local user too. |
| `src/sandbox/` providers (E2B, Daytona, InstaBox, Freestyle) | 1249 | **Q3** on which providers stay. | Phase 19 picks one first and the rest follow. |
| `src/cli/` (TUI panes, chat, render, claude-shell) | 3219 | **Simplify.** Keep `claude` and `machines`. **Q4** on the TUI and panes. | Largest module; most of it serves multi-session chat that Phase 19 reduces to one command. |
| `Dockerfile`, `deploy/`, `.dockerignore` (ECS deploy, Phase 7) | ~200 | **Delete.** | Phase 7 targets Fargate and Neon. Phase 19 is a local computer. |
| `pg`, `@types/pg`, `@electric-sql/pglite` in `package.json` | — | **Delete.** Add nothing in their place. `node:sqlite` is built into Node. | D2. |

## Schema

`src/storage/schema.sql` is rewritten for SQLite and already carries the single-user shape:

- Kept, with `user_id`: `machines` (gains `harness_session_id`, D8), `sandbox_connections`, `subscriptions`, `connections`.
- Dropped under D7 and D8: `sessions`, `messages`, `events`, `model_tokens`, `model_usage`, `connector_usage`, `bots`, `conversations`, `notes`.
- Dropped: `orgs`, `api_keys`, `agents`, `agent_versions`, `users` (org columns), `tokens`, `login_throttle`, `memberships`, `invites`, `audit_log`, `model_keys`, `image_builds`, `devices`, `device_commands`, `models`.
- `src/storage/schema.sql` is not yet cut to this list. The current file still has the chat tables, and P20.3 removes them.
- Changed: `TEXT` for ids and timestamps, `INTEGER` for booleans, `BLOB` for sealed values. Timestamps are ISO-8601 strings with a `strftime` default. JSON is `TEXT`, parsed by zod.
- Dropped Postgres features: `gen_random_uuid()`, `timestamptz`, `jsonb`, `bytea`, `tsvector`, `text[]`, `ON CONFLICT ... WHERE` upserts (rewritten as plain statements), `FOR UPDATE SKIP LOCKED` (replaced by a transaction, since one process claims turns).

## Units

| Unit | Decides |
|------|---------|
| [P20.1 Schema and store](PHASE20_P20.1_SCHEMA_AND_STORE.md) | `node:sqlite` adapter behind the existing `Db` interface, `migrate()`, one user row, and every query rewritten with `user_id`. |
| [P20.2 Config](PHASE20_P20.2_CONFIG.md) | One zod config schema with every default; no literal in code. |
| [P20.3 Deletions](PHASE20_P20.3_DELETIONS.md) | The table above, executed in order, each step with the typecheck and the tests green. |
| [P20.4 Single process](PHASE20_P20.4_SINGLE_PROCESS.md) | `src/serve/main.ts` only, shared database handle, local token, shutdown on SIGINT and SIGTERM. |
| [P20.5 Tests](PHASE20_P20.5_TESTS.md) | Each test file opens a temporary SQLite file; no PGlite. |

## Build order

1. P20.2 config schema, so no later step adds a literal.
2. P20.1 schema and store, with a passing store test on a temporary file.
3. P20.3 deletions in this order: chat CLI and turn-only session code, chat tables, the turn path (worker turn, queue, gateway), memory recall and epochs, device code, org and membership code, auth, bootstrap, the separate proxy and worker entry points, the deploy files. Typecheck and tests after each.
4. P20.4 and P20.5, then the end-to-end run with `npm run start`.

## Open

- **Q1** Resolved by D7: epochs and bots are deleted.
- **Q2** Resolved by the owner: keep the GitHub connector (`src/connectors/github/`). P20.3.11's delete step does not apply.
- **Q3** Resolved by the owner: keep all sandbox providers (E2B, Daytona, InstaBox, Freestyle). P20.3.11 keeps them.
- **Q4** Resolved by D7: the app's chat UI is deleted. The harness's own UI is the chat.
- **Q5** Does the local process need a token for the CLI to reach it on localhost? Phase 19 says yes ("a local token for the CLI"). Recommendation: keep one zod-validated token in the config file, generated by `init`.
- **Q7** Modules the deletion table does not list: `src/claude/`, `src/harness/` (`login.ts`, `proxied.ts`, `codex.ts`), `src/credentials/`, and the untracked leftovers (`worker.log`, `migrate-p17-3.mjs`, `inspo/`, `packages/`). Recommendation: keep the Phase 19 custody and proxy code, delete the leftovers after the owner confirms. Classified in P20.3.
- **Q6** Sealing key: the vault key comes from the environment today. Recommendation: keep it in the one config file with mode 0600, as Phase 19's custody rule (P19.4) requires.

## Blockers

None yet. Q1–Q4 change which files P20.3 deletes; Q5 and Q6 change the config schema in P20.2.
