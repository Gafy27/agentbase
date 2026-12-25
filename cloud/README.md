# agentbase cloud

The control plane on Cloudflare Workers. Phases 1 to 5.2: the Worker, settings, the owner's password sign-in, tokens with scopes, machines,
git connections, agent turns with their event stream, terminals, and approvals.
## What is here

| Path | What it is |
|---|---|
| `src/index.ts` | The Worker: dispatch, `x-request-id`, and `{ error, request_id }` errors |
| `src/routes.ts` | The route table. The only place a route exists, and each entry carries its access rule |
| `src/access.ts` | The access rule per route (public, refresh, or a scope), zod-checked, and the 401 and 403 it returns |
| `src/tokens.ts` | Token format (`abs_`, `abr_`, `abk_`), scopes, lifetimes, and the SHA-256 hash. All of them zod schemas or named constants |
| `src/api.ts` | Scoped handlers: `/tokens` (admin) |
| `src/machines.ts` | `/machines` and its actions (create, pause, resume, check, delete, sessions), `/sandbox-providers`. A sandbox is created on first use. A cold User object reads each sandbox's state from E2B once |
| `src/drivers.ts` | `CLOUD_PROVIDERS` (P7.1): the providers the API accepts, each with its driver. A provider joins it in the change that passes its live test. Imports driver modules only, so the live test can import it in Node |
| `src/e2b.ts` | The E2B driver: its calls, its key check and its idle-timeout limits. Its SDK loads on first use, so the test pool never imports it |
| `src/agent37.ts` | The Agent37 driver (P7.1), over fetch with zod-parsed answers. Headless, so no terminal. In `CLOUD_PROVIDERS`; its live test against staging is still to run |
| `src/vercel.ts` | The Vercel Sandbox driver (P7.1): a persistent sandbox per machine, stop and resume through snapshots, the image as a tagged builder snapshot. Its key is a JSON string of team, project and token. In `CLOUD_PROVIDERS`; its live test is still to run |
| `src/freestyle.ts`, `src/boxd.ts`, `src/boat.ts`, `src/instabox.ts`, `src/daytona.ts` | The SDK-backed drivers (P7.1) for the five remaining providers, each in `CLOUD_PROVIDERS` with its live test still to run. Settings come from `src/sandbox/<provider>/settings.ts` (zod). Shared helpers: `src/sdk-common.ts` |
| `src/agents.ts` | The agent registry for `/agents`, with the names the local API uses |
| `src/providers.ts` | Provider keys (`/providers`, names from `CLOUD_PROVIDERS`) and agent logins (`/subscriptions`). zod schemas for the bodies, the views and each login file. One read-only call checks a key before it is sealed |
| `src/connections.ts` | Git connections (P2.5): `/connectors`, `/connections` and a GitHub device sign-in (`/connections/:id/sign-in`, `/connections/sign-ins/:id`). Forge defaults and bodies are zod schemas, parsed at load. A pasted key or a sign-in's token is sealed and never returned |
| `src/repos.ts` | `GET /git/repos?provider=` (the forge's repository list, as the local server lists it). The list uses the user's stored GitHub sign-in and renews it first when it is near expiry |
| `src/renewal.ts` | Forge token renewal: a GitHub user-to-server token is refreshed with its single-use refresh token before it expires (`GITHUB_RENEW_MARGIN_MINUTES` before). The new pair is stored by compare-and-set. A refresh that GitHub ends breaks the connection, so the next call asks the user to sign in again |
| `src/terminal.ts` | `GET /agent-session/terminal` (P5.1): the websocket a terminal connects to. The Worker checks the upgrade, the session and its machine, and wakes a paused sandbox, then the User object relays the pty |
| `src/git.ts` | Git credentials in a sandbox (P4.1). Writes the git helper and one owner-only cache file per connection, through one exec. The raw token is never in the script text in plain form |
| `src/turns.ts` | Agent sessions and turns (P4.1, P5.2): `POST /machines/:id/sessions` (with its `policy`), `POST /agent-sessions/:id/turns` (body `text`, answers `202 { turn, state }`, as the local server does), and the SSE stream `GET /agent-sessions/:id/events` (`Last-Event-ID` or the `after` query resumes). The pump reads each turn's log and approval mailbox in the sandbox on the User object's alarm and stores the events, the requests and both offsets |
| `src/agent-sessions.ts` | The headless routes under the local contract: `POST /agent-sessions` (the machine named in the body), `GET /agent-sessions/:id`, `POST .../model`, `POST .../cancel` and `POST .../end`. A repo or a bundle is refused (409) until the cloud can start from one |
| `src/interactive.ts` | Interactive sessions: `POST /agent-session` starts Claude Code in a detached tmux session in the sandbox and answers `attach: "pty"`, so the terminal relay attaches to it. `POST /agent-session/end` reads the login back |
| `src/launch.ts` | The launch the Worker writes: the Claude Code command, the tmux start, the seed of the config dir and the login placement. Pure string builders. `test/launch.test.ts` holds the command to the local server's text |
| `src/approvals.ts` | Approvals (P5.2): the hook's Claude Code settings and `POST /agent-sessions/:id/approvals`. The hook itself is `../src/agent/approval-hook.ts`, the text the local server places too. The answer is written into the sandbox, and refused once the hook's deadline has passed |
| `src/agents.ts` | The agent registry. `headless` says which agents run turns and where their login is. The policy-to-flag map is `../src/agents/claude-code/policy.ts`, shared with the local server |
| `src/account.ts` | `POST /auth/logout` (session) and `DELETE /account` (admin): mark deleting, destroy sandboxes, wipe the object, delete its backups |
| `src/backups.ts` | Backups and restore (P6.3): the snapshot's zod schema, the R2 keys, retention, `POST /operator/backup` and `POST /operator/restore` |
| `src/settings.ts` | Settings as a zod schema, `ENVIRONMENT` included. A missing or bad setting returns 500 and names it, never its value. `keyringOf` is the one place the keyring is loaded |
| `src/auth.ts` | `GET` and `POST /auth/login` (the web's password form, session cookie), `POST /auth/token` (CLI and desktop: the password, returns a token pair) and `POST /auth/refresh` |
| `src/owner.ts` | The one owner: the fixed user id `owner`, and the password check against `OWNER_PASSWORD_HASH` (PBKDF2-SHA256, 100,000 rounds, Web Crypto, constant-time compare) |
| `src/user.ts` | The `User` Durable Object, one per user id (the owner's, `owner`): the `users` row, the `tokens` table, the session, turn and event tables, and the `jobs` table. One alarm runs the due pump jobs, the key rotation job (P6.1) and the daily backup (P6.3), then re-arms itself |
| `src/sealed.ts` | Cookie values sealed under the vault keys (AES-GCM), so the browser can read neither the state nor the session |
| `src/vault.ts` | AES-256-GCM on `node:crypto` (`nodejs_compat`), synchronous. The layout is the control plane's: iv, tag, ciphertext. Key ids are stored beside the blob, never in it |
| `src/log.ts` | The only log path. One JSON line per request (`event: request`) and one `server_error` line per 5xx, under the request id the client got. Every line passes `src/credentials/secret-scan.ts` and an email scrub before it is written |
| `src/limits.ts` | Rate limits (P6.2): a Cloudflare Rate Limiting binding per IP on `/auth/*`, per token elsewhere, checked before any User object is woken |
| `src/db.ts` | The SQLite adapter from the spike, unchanged |

`wrangler.jsonc` holds the Worker name and bindings only. Routes, domains and settings come from the dashboard or
`wrangler secret put`. `.github/workflows/cloud-deploy.yml` (repo root) deploys staging, runs the live tests, then deploys production.

## Settings

| Name | Meaning |
|---|---|
| `OWNER_PASSWORD_HASH` | The owner's password, hashed: `node scripts/owner-password.mjs` prints it. Set it with `npx wrangler secret put OWNER_PASSWORD_HASH --env <name>` |
| `PUBLIC_URL` | The Worker's public origin. The web form posts to `PUBLIC_URL/auth/login`, and a post from any other origin is refused |
| `VAULT_KEYS` | JSON object of key id to base64 32-byte key |
| `VAULT_KEY_ID` | The key id that seals new values. It must be in `VAULT_KEYS` |
| `ENVIRONMENT` | `development`, `staging` or `production` |
| `GITHUB_APP_CLIENT_ID` | Optional. The GitHub App's Client ID for device sign-in. Without it a sign-in must name one |
| `GITHUB_RENEW_MARGIN_MINUTES` | Default 60. A GitHub sign-in whose token expires within this many minutes is renewed before a repo list or git call uses it |
| `QUOTA_MACHINES` | Most live machines per user. Default 10. A machine that is destroyed frees its slot |
| `QUOTA_LIVE_SANDBOXES` | Most sandboxes running per user at once. Default 3. Checked when a sandbox is created or resumed |
| `QUOTA_CONCURRENT_TURNS` | Most turns running per user. Default 2. Checked when a turn starts, in the same step that records it. A turn that ends frees its slot |
| `QUOTA_OPEN_TERMINALS` | Most open terminals per user, one per session with an open pty (a kept pty counts). Default 4. A session that already has a pty reconnects to it without taking a slot |
| `QUOTA_API_TOKENS` | Most live API tokens per user. Default 20. A revoked or expired token frees its slot |
| `BACKUP_RETENTION_DAYS` | Days of daily backups kept per user in R2. Default 30. Must be a whole number of at least 1 |
| `OPERATOR_KEY` | Optional, at least 32 characters. The bearer key of `/operator/restore` and `/operator/backup`. Unset, both refuse every caller |
| `PTY_KEEP_SECONDS` | Optional, default `60`. How long a terminal's pty stays open after its last client leaves, so a reconnect gets the same screen |
| `PUMP_SECONDS` | Seconds between pump ticks for a running turn. Default 3 |
| `APPROVAL_SECONDS` | How long the hook waits for an answer before it denies. Default 600 |
| `APPROVAL_GRACE_SECONDS` | Seconds the agent's own hook timeout runs past the deadline, so the hook's deny always comes first. Default 10 |
| `APPROVAL_PUMP_SECONDS` | Seconds between pump ticks while an approval request is open. Default 1 |
| `PUMP_MAX_FAILURES` | Failed ticks in a row before a turn ends as `failed` with cause `pump`. Default 5 |
| `STREAM_POLL_SECONDS` | How often an open event stream checks for new events. Default 1 |
| `STREAM_KEEPALIVE_SECONDS` | Idle seconds before a stream sends a keepalive comment. Default 15 |
| `MAX_PROMPT_BYTES` | Largest prompt a turn accepts. Default 65536 |

The nine tunables above are optional. A bad value fails settings with the name, like any other setting.

Local: copy `.dev.vars.example` to `.dev.vars`. Deployed: `wrangler secret put <NAME> --env staging`, or the dashboard.

## Environments and key rotation (P6.1)

Each environment is a wrangler env (`staging`, `production`) with its own Worker, its own `USER` namespace and its own
settings. Nothing is shared between them, so a token minted in staging names a user that production's storage has never seen.

Key rotation, from a new key to the old one being removed:

1. Add the new key to `VAULT_KEYS` and keep `VAULT_KEY_ID` on the old id. Both keys open values.
2. Set `VAULT_KEY_ID` to the new id. New values seal under it.
3. Each User object runs the job on its next wake, which any request causes. The job re-seals 50 rows per alarm and then
   asks for another alarm while rows remain. It walks every sealed column in `SEALED_COLUMNS` (`src/user.ts`). A row that
   opens under no key is logged and left alone, and the job stops once only such rows remain.
4. Remove the old key from `VAULT_KEYS` when no row names it. The check is the storage itself: no route reports it. Backups are
   sealed too and name no key, so a key also stays until no backup sealed under it is inside the retention window
   (`BACKUP_RETENTION_DAYS`, 30 days by default).

**Open gap:** there is no directory of User objects, so nothing can list the objects that have not woken since step 2. A
user who stays away keeps its old key id until it wakes. Until a directory or a sweep exists, remove an old key only after
every object has woken since step 2, or accept that a dormant user's secrets stop opening.

## Run it

```bash
npm install
npm test          # vitest under workerd. The owner's password is test/owner.ts, and its hash is the test value in vitest.config.mts. On a VM where the one-process run stalls at worker startup, run the files one at a time: npx vitest run test/<file>
npm run test:live -- e2b  # P7.1: one provider on a deployed Worker, for real; needs AGENTBASE_LIVE_URL, AGENTBASE_LIVE_TOKEN, AGENTBASE_LIVE_KEY
npm run typecheck
npm run dev       # wrangler dev --local, needs .dev.vars
```

## Rules this phase keeps

- A sign-in with the wrong password writes nothing. The row is written only after the password is confirmed.
- The user id is the owner's fixed id, `owner`. It never comes from the path. Only letters, digits and underscores are accepted, because the
  token format in phase 1.2 splits on a dot.
- No debug routes.
- Only the SHA-256 of a token is stored. A token is shown once.
- A wrong user, wrong secret, expired, revoked or refresh-kind token gets the same 401. Only a valid token without the
  scope gets 403, and the body names the scope.
- Replaying a spent refresh token revokes its whole family, so the newest session dies too.
- An API token cannot hold a scope its creator lacks.
- Logout ends only the caller's sign-in family. Other devices and API tokens keep working.
- Deletion confirms with the account's email, marks the account deleting (every later request is 401), destroys each
  sandbox, then wipes the User object. A sandbox that fails to destroy is listed in `sandboxes_left` and the account is still deleted.
- Every route declares an access rule. `test/routes.test.ts` fails on one that does not.
- Sealed values carry a key id in their row (`key_id`, or `sealed_key_id` and `renewal_key_id`). NULL is the local install's
  key: `openColumn` tries every key in the keyring for it. A value the Node vault sealed opens here unchanged
  (`test/vault.test.ts`).
- No route returns a stored secret. `test/secrets.test.ts` walks every GET route's response for a sealed value and its plaintext.
- Every log line is scrubbed by `src/credentials/secret-scan.ts` before it is written.
- A provider key is checked before it is stored. A refused key is 400, a key that cannot be checked is 502, and neither writes a row
  (`test/providers.test.ts`). `DELETE /providers/:id?name=` takes the provider name as `:id`.
- A git connection's key or token is sealed, and no route returns it. A device sign-in's device code is sealed in the `sign_ins` table, so the sign-in survives the object sleeping. It ends at approval, denial, expiry (10 minutes) or deletion, and a sign-in answers only to the user who started it.
- A terminal's pty is one per session, shared by its clients. It is kept `PTY_KEEP_SECONDS` after the last client leaves, then closed. tmux keeps the session running. A session on another user's object is 404.
- Agent logins are validated as the file each agent keeps (`providers.ts`) before they are sealed. The Worker never reads a disk. A provider key in a message is written as `[redacted: <kind>]`.
- Every protected route loads the settings first, so a missing or bad `ENVIRONMENT` (or any other setting) is a named 500
  (`test/environments.test.ts`).
- Staging and production share nothing. A staging token gets 401 on production, and the reverse
  (`test/live/environments.test.ts`, against the deployed Workers).
- Key rotation re-seals every row under the active key, and afterwards every value still opens and no row names the old key
  (`test/rotation.test.ts`).
- Production deploys only from a `cloud-v*` tag, and only after the staging deploy and its live tests pass for that commit.
  A commit without the tag runs no deploy job.
- A turn runs `claude -p` in the sandbox in the permission mode its session's policy maps to (`src/agents/claude-code/policy.ts`).
  `all` runs in `bypassPermissions` with no hook. `ask` and `edits` place the approval hook and route each tool call the policy does not
  allow to it. A session that names no policy asks, as the local server does. The sandbox is the isolation.
- An approval request is stored once, with the deadline the hook wrote on its mailbox line. The server keeps no timer for it: the hook denies
  at its deadline, and the server refuses an answer once that deadline has passed. A refused answer writes nothing (409).
- A request's answer is written by `driver.run` through `answerCommand`, under a temporary name and renamed into place. A request the session does not have is 404.
  A request is closed once it is answered, its turn ends, or its deadline passes, and a closed request is 409.
- While a request is open, the pump ticks every `APPROVAL_PUMP_SECONDS`, so the client sees it at once. The mailbox offset and the log offset move in the same
  transaction as the events and the requests they stored (`test/turns.test.ts`).
- A turn's output is a log file in the sandbox. The pump reads only complete lines from the byte offset it last stored, so a partial line is never stored and a failed tick is retried with the same bytes (`test/turns.test.ts`).
- One turn runs at a time per session (409 while one runs). A new turn on the same session resumes the agent's conversation.
- Each turn's events are stored with increasing ids. `error` and `turn_end` are stored once per turn. The stream resumes from `Last-Event-ID` and closes when no turn is running.
- A turn ends as `failed` when the agent exits non-zero, when the sandbox is gone (`sandbox_gone`), or after `PUMP_MAX_FAILURES` failed ticks (`pump`).
- The git setup runs once per session start. The token is written to an owner-only cache file, and the git config holds only the helper.
- An interactive session's login is placed in its config dir before the agent starts, owner-only, and the command carries it as base64 only. The
  start answers `attach: "pty"` and never an ssh path. A session's tmux session starts once: a session already running is left as it is.
- A login the agent refreshed is read back when an interactive session ends (`POST /agent-session/end`, or the headless `end`), and when a headless
  run exits (its pump tick, before the turn ends). OAuth refresh tokens are single-use, so the stored login goes stale on a refresh unless it is kept. It
  is stored only if the file is that provider's login, it differs from the stored one, and the stored one is still the login the run was given
  (`turns.login_sealed`, `replaceSubscription`), so a login saved again during a run is never overwritten. Otherwise nothing changes (`src/logins.ts`).
- A headless session starts from a repo URL: each turn makes its working directory, a worktree of the repo's clone on its own branch, before the agent
  runs in it. Without a repo the directory is empty. `GET /machines/:id/sessions` lists each session's `repo`.
- `GET /agent-sessions/:id/events?turn=` carries one turn's events and closes once that turn ends. A turn of another session is 404, and a bad id is 400.
- A sandbox the provider removed: a new session starts in a new one, as the local server does. A resumed session is a 409, since its
  conversation was on that sandbox.
- `GET /git/repos` lists the repositories of a forge (default `github`) with the user's stored sign-in. A sign-in whose token expires within
  `GITHUB_RENEW_MARGIN_MINUTES` is renewed first, its new refresh token stored by compare-and-set (`src/renewal.ts`). Without a connection the
  answer is 409 `connect github first`; a forge without a list on the Worker (only GitHub has one) is 409 `has no repository list yet`; a forge
  that refuses the list is 502. A sign-in GitHub ended is broken, and the next call is 409 until the user signs in again.
- Not in the cloud yet, and refused or not done: a headless session that starts from a bundle (409), connector tools (the start notes that none are
  offered), a login refresh of a run that was cancelled (the process is killed before its read-back), an interactive launch of any agent but
  Claude Code (409), and a turn's git setup does not renew a GitHub token first (only `GET /git/repos` does). `POST /agent-session/ssh` answers
  409 `e2b has no ssh path for this session`: the Worker's providers have no ssh path, and a session attaches by pty.
- Session reads (`GET /agent-sessions/:id/events`) use the `sessions:write` scope. No read-only session scope exists yet.

## Quotas, rate limits and logs (P6.2)

- A user past a quota gets 429 `{ error: "quota", quota, limit, request_id }`. Machines, live sandboxes, API tokens and running turns are checked in the
  User object, inside the transaction that inserts (`test/machines.test.ts`, `test/tokens.test.ts`, `test/turns.test.ts`). A terminal is checked
  where its socket is accepted (`test/terminal.test.ts`). The 11th machine is refused, and deleting one lets the next through.
- The rate limits are the Cloudflare binding `AUTH_RATE_LIMITER` (30 a minute per IP, `/auth/*`) and `API_RATE_LIMITER` (120 a minute per
  token, or per IP without one). A limited request is 429 with `retry-after` and never reaches a User object (`test/rate-limits.test.ts`).
  The limits live in `wrangler.jsonc`, not in settings: the binding takes its limit from its own config. `vitest.config.mts` repeats them for the test pool.
- Every request writes one `request` line: `ts`, `level`, `event`, `request_id`, `user_id`, `route` (the pattern, not the path), `status`, `ms`.
  A server error also writes one `server_error` line under the same request id. Bodies and emails are never logged, and a provider error
  is logged by its name only (`test/logs.test.ts`).

## Backups and restore (P6.3)

- Each User object takes a backup once a day, from its one alarm. The first is due a day after the account is first seen. A backup
  is `backups/<user_id>/<YYYY-MM-DD>.sealed` in the environment's R2 bucket: a snapshot of every table in the object, taken in one
  synchronous step, as JSON, then sealed whole under the active vault key (AES-256-GCM, the vault's own layout). So nothing in it is
  readable without a vault key: not the email, not a sandbox name, not a provider key (see `RESTORE_RUNBOOK.md`).
- A backup older than `BACKUP_RETENTION_DAYS` is deleted when the next backup is written. Retention is a setting, not a constant, and
  there is no separate R2 lifecycle rule to keep in step with it.
- `POST /operator/backup` `{ user_id }` takes a backup now. `POST /operator/restore` `{ user_id, date, confirm }` writes one back, where
  `confirm` must be the user id. Both take `OPERATOR_KEY`, never a user's token, and both are in the route table.
- `scripts/restore.ts <user_id> <date>` asks for the user id, then calls the restore route. The data never passes through the script.
- A restore replaces every row of the object, then revokes every token, so each device signs in again. It is refused (409) while a turn
  is running or the account is being deleted, and a refusal changes nothing.
- Account deletion deletes the account's backups after the wipe. A backup that cannot be deleted is listed in `backups_left`. If R2
  cannot be listed at all, the request fails after the wipe: the account is gone, and its backups stay until someone removes
  `backups/<user_id>/` by hand.
- A snapshot is built in memory in one request. A very large object, mostly its events, has not been measured against the Worker's
  memory limit. If one gets close, export it in pieces.

Rules this phase keeps:

- A backup holds only the object's own rows, sealed whole. It is never written for a user who has no account or who is being deleted.
- A snapshot is validated by zod before a restore writes anything. Every table and column must exist in this schema, or the whole
  restore is refused.
- Old backups are deleted only after the new one is written. A failed write throws before any older backup is touched.
- Restoring a backup into another user's object is refused: the snapshot's `user_id` must match the route's.
- A failed backup is logged with its error name only and retried an hour later.

`test/backups.test.ts` covers the backup, the daily alarm, retention, the restore and its refusals, the operator routes, and account
deletion. The restore drill in `RESTORE_RUNBOOK.md` is not run here: it needs a deployed staging Worker.

## Load check (P6.4)

`test/load/check.ts`, run with `npm run load:check` (Node 22.6 or later, for `--experimental-strip-types`). It is by hand, never in `npm test`.
The API case lists machines at a rate from test accounts against a deployed Worker. Every number is an environment variable with no
default: `AGENTBASE_LOAD_URL`, `AGENTBASE_LOAD_TOKENS` (comma-separated, one per test account), `AGENTBASE_LOAD_LIST_PER_SECOND`,
`AGENTBASE_LOAD_SECONDS`. A missing or bad one prints its name and rule, never its value. The turns and terminals cases wait for P4 and P5.

## Not verified here

- A live sign-in with the owner's password on a deployed Worker, and a `wrangler deploy --env staging`. Both need the owner's password and Cloudflare account.
  `wrangler deploy --dry-run --env staging` and `--env production` build.
- The cross-environment and rotation checks on deployed staging, and the tagged deploy in CI. They need the staging and
  production URLs, the tokens and the GitHub environments. `test/live/environments.test.ts` skips without them.
- The rate limit binding runs under miniflare in the tests. Cloudflare's own enforcement is checked only by a deployed Worker.
- The live-sandbox quota reads the count, then starts the sandbox. Two starts that arrive together can both pass the read, so the
  quota can be exceeded by one while they race. The machine and token quotas do not have this gap.
- The Composio key. It is not built yet. The R2 buckets are named in `wrangler.jsonc` (P6.3); create them in the account before a deploy.
- The staging restore drill and the production restore run. They need the deployed Workers, their R2 buckets and the operator key.
- Installs: `npm ci` fails on the committed lock, because wrangler 4.x peer-depends on vitest 4 and the test pool needs
  vitest 3.2. Use `npm ci --legacy-peer-deps`, as CI does.
- Approvals on E2B (P5.2's staging checks): an ACP client gets a request and "allow" runs the tool, no answer denies and the turn
  continues, and a redeploy during a request loses neither. The tests use a fake sandbox that keeps the files.
- Claude Code's own reading of the hook's `--settings` on a real run. The shell quoting is checked, the CLI is not run here.
