# P18.2 Interactive sessions: the server builds the launch, the CLI runs it

Status: DRAFT (pass 2, 2026-12-10). Not reviewed. No D is BINDING. Open: Q145. Blockers: B-130.
Depends on: [P18.1](PHASE18_P18.1_LAUNCH_PLANNER.md) (planner and mode-aware adapter); [P1.3](../phase-1/README.md) (sessions, messages, endpoints); [P2.1](../phase-2/README.md) (claim, lease, end); [P4.1](../phase-4/README.md) (CLI config and sign-in); [P5.1](../phase-5/README.md) (named sandboxes); [P9.1](../phase-9/README.md) (payers); [P13.1](../phase-13/README.md) (chat CLI terminal handling).
Amends: [P2.1](../phase-2/README.md) (claim skips interactive messages); [P1.3](../phase-1/README.md) (three routes).

## Design

Today `npm run claude -- <sandbox-id>` (`src/cli/claude-shell.ts`) opens SSH to an InstaBox sandbox and runs `claude` with no connectors, memory or permissions. The server builds the launch. The CLI runs it.

```
CLI                                       server                                      sandbox
 │ POST /sandboxes/:name/claude-session ─► member? payer? named InstaBox sandbox?
 │                                        session + message (kind interactive, running, lease)
 │                                        planLaunch(mode interactive) → command
 │ ◄── { sessionId, messageId, command, leaseSeconds, notices }
 │ ssh (openSshSession) ──────────────────────────────────────────────────────────► exec <command>
 │ POST /claude-session/:messageId/renew    every leaseSeconds / 3
 │ SSH child exits, errors or gets a signal ► POST /claude-session/:messageId/end   (placeholders deleted)
 │ (CLI lost) ───────────────────────────────► maintenance sweep ends it once the lease expires
```

The CLI holds no connector, memory or permission knowledge.

## Invariants

- **L1** An interactive message holds placeholders only while its lease is live. End and the sweep delete them.
- **L2** `claimTurn` never returns an interactive message, whatever its lease state.
- **L3** The start response holds no subscription, org key or provider credential. Neither the server nor the CLI logs the command or a placeholder.
- **L4** An interactive run and a chat turn on one session never overlap (`one_open_message`).
- **L5** Connectors and permissions match a turn: `planLaunch` in interactive mode gives the same `env`, `mcp_servers` and `permissions` as a turn (P18.1 L3).
- **L6** A chat turn and an interactive run on one session share one conversation (D6).

## Decisions

### D1 — Start: `POST /sandboxes/:name/claude-session`

Body: `{ model? }`. When given, it must be an enabled `models` row for `claude-code`. Omitted, the table's Claude Code default applies (P14.1 D11). No model id is written in code.

The server checks in order, and refuses each with a reason before any row exists:

1. The caller is an active member of the org (`ForbiddenError`, 403).
2. The named sandbox exists in the org (P5.1) and is on InstaBox (D9, `ConflictError`, 409).
3. A payer exists for `claude-code` (`payers()`, P9.1 D3). Otherwise `ForbiddenError` (403), with the reason text `runTurn` uses.
4. `PROXIED["claude-code"]` exists (P18.1 D5). Without it the planner would throw after rows exist.

Then it creates the session on the named sandbox's machine and the interactive message: state `running`, `lease_owner` = the caller, `lease_expires_at` = now + `cfg.leaseMs`. It calls `planLaunch` with `mode: "interactive"`, `bot: null`, `text: null`, and returns the zod-parsed `ClaudeSessionStart`, kept in `src/storage/entities.ts` beside the session schemas:

```ts
{ sessionId: uuid, messageId: uuid, command: string, leaseSeconds: number, notices: string[] }
```

`leaseSeconds` is `cfg.leaseMs / 1000`. `notices` says what was wired and what was skipped. The CLI has no event stream, so without them a user never learns a connector was skipped. If `planLaunch` still fails after the rows exist, the sweep (D5) ends the message when its lease expires.

### D2 — `messages.kind` marks interactive messages

```sql
kind text NOT NULL DEFAULT 'turn' CHECK (kind IN ('turn', 'interactive'))
```

Added as `ALTER TABLE messages ADD COLUMN IF NOT EXISTS kind ...` in `src/storage/schema.sql`, the file's pattern for later columns. The default keeps every existing row a turn. The lease and placeholder columns serve both kinds. `one_open_message` keeps a chat message from overlapping an interactive run.

Rejected: a new `state` value (`one_open_message`, `renewLease`, `endTurn` and `claimTurn` all key on `state`); a separate table (copies the lease columns, and placeholders reference messages); a boolean (no room for a later kind).

Build gate: the migration runs on the production database only after the owner approves (B-130).

### D3 — `claimTurn` skips interactive messages

`claimTurn` (`src/worker/queue.ts`) adds `m.kind = 'turn'` to its `WHERE`. That covers all three branches: pending, expired running, and queued on an idle session. A chat message sent while the terminal is open queues, and runs after the interactive message ends and the session goes idle.

### D4 — Renew and end

- **`POST /claude-session/:messageId/renew`**: the caller must be the message's author. Calls `renewLease(db, messageId, caller, cfg.leaseMs)`. A `null` result is `ConflictError` (409).
- **`POST /claude-session/:messageId/end`**: the caller must be the author. Follows `endTurn` (`src/worker/queue.ts`): the message goes `running` → `done`, the session `running` → `idle`, and the placeholders are deleted in the same transaction. Ending an ended message succeeds without change, so a retried end is safe. The placeholder delete is a store helper, unless one exists.

### D5 — The sweep ends lost sessions

`sweepInteractive(db)` in `src/worker/maintenance.ts` finds messages with `kind = 'interactive'`, `state = 'running'` and an expired lease. It runs the D4 end for each and returns the count. It runs in the same loop as `sweepIdle`. A remote Claude Code process can outlive a lost CLI. Deleting its placeholders revokes its model and connector access, so the design does not rely on the SSH channel closing the process.

### D6 — Interactive runs keep the session's conversation

An interactive run does not stream output, so nothing reads its harness session id. `sessions.harness_session_id` would go stale, and the next chat turn would resume an older conversation. So:

- If the session has a `harness_session_id`, the launch uses `--resume <id>`.
- If not, the start mints a UUID, stores it on the session before the launch, and uses `--session-id <id>`.

Turns and interactive runs share `CLAUDE_CONFIG_DIR`, so they share one conversation store. `--session-id` is checked by B-128 (P18.1).

### D7 — Only the response carries placeholders

Placeholders are valid for one lease, and the start response is the only place the CLI receives them. The server never logs the command. The audit record holds connection ids and scopes, as `turn.connections` does. Errors name the reason only. The CLI prints the sandbox name and session id, never the command or a placeholder.

### D8 — The CLI only runs the command

`src/cli/claude-shell.ts`, in order:

1. Reads the sandbox name and the token from `src/cli/config.ts`.
2. Posts the start and parses the reply with zod.
3. Opens SSH with `openSshSession` and runs `exec <command>`. `sshArgs` and its test stay.
4. Renews every `leaseSeconds / 3` until the SSH child exits.
5. Calls end once on every exit path: the SSH child exits, an error is thrown, or SIGINT, SIGTERM or SIGHUP arrives. The terminal is in raw mode and shares input with SSH, so Ctrl-C reaches Claude Code. The real end signal is the SSH child exiting. Signal handlers must `await` the end call before exit, since `process.on("exit")` cannot await an HTTP call.
6. If end fails, prints one redacted line. The sweep (D5) covers it.

### D9 — InstaBox only

The endpoint refuses a named sandbox on any other provider with `ConflictError` (409) and the reason "the interactive shell is InstaBox only". The planner stays provider-neutral.

## Open questions and blockers

| Id | Question or blocker | Recommendation |
|----|---------------------|----------------|
| Q145 | The CLI signs the SSH certificate with `INSTABOX_API_KEY` (`src/cli/claude-shell.ts`, `Env` schema). That is a provider key on the user's machine, which P8.1 says the worker keeps. This unit keeps the current signing. | Resolve before the build, not after. Move signing to the server: the CLI sends its public key, the server returns the certificate and SSH target. That changes the start response and removes the key from the CLI's environment. |
| B-130 | Running the `messages.kind` migration on the production database | Build gate (D2). This design does not run it. |

## Test plan

Acceptance tests for this unit. They run on pglite, as the existing store and server tests do.

- The start refuses a non-member, refuses when there is no payer, and refuses when `PROXIED["claude-code"]` is missing. Each refusal creates no row.
- `claimTurn` never returns an interactive message, including one whose lease has expired.
- The sweep ends an expired interactive message and deletes its placeholders.
- The CLI sends the command to the remote shell unmodified, and never prints the command or a placeholder in full.
- `planLaunch` in both modes gives equal `env`, `mcp_servers` and `permissions` (P18.1 L3).

## Changelog

| Pass | Date | Ids | Change | Rejected | Picked by |
|------|------|-----|--------|----------|-----------|
| 1 | 2026-12-10 | G1–G3, D1–D9, L1–L4; Q143–Q145, B-130–B-131 | First pass. Start, renew and end endpoints on the `[collection, id, action]` router; `messages.kind` marks interactive messages; `claimTurn` skips them; a sweep ends lost sessions; the CLI runs the returned command. | A new message `state` (D2). A separate table (D2). A new status code for refusals (D1). A fresh conversation per interactive run (D6). | designer, from the owner's brief of 2026-12-10 |
| 2 | 2026-12-10 | L1–L6, D1–D9; Q145, B-130 | Simplified. Goals merged into invariants (G1 is L5, G2 is L1, G3 is L6). Removed the model-id question (answered in D1), the bot question (a non-goal), the Codex blocker (a P18.1 non-goal), the observed-code section (it repeated D3 and Q145), and the `ForbiddenError` mapping note. Added the `PROXIED` check to the start refusals (D1 step 4) and a test for it. Q145 is now a recommendation to resolve before the build. | Options table for D2, shortened to the rejected alternatives. | designer's cut, this chat (roast request) |
