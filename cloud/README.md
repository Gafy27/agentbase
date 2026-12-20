# agentbase cloud

The control plane on Cloudflare Workers. Phases 1 to 5.2: the Worker, settings, WorkOS sign-in, tokens with scopes, machines,
git connections, agent turns with their event stream, terminals, and approvals. The spike in `../cloud-spike` stays for reference.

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
| `src/agents.ts` | The agent registry for `/agents`, with the names the local API uses |
| `src/providers.ts` | Provider keys (`/providers`, names from `CLOUD_PROVIDERS`) and agent logins (`/subscriptions`). zod schemas for the bodies, the views and each login file. One read-only call checks a key before it is sealed |
| `src/connections.ts` | Git connections (P2.5): `/connectors`, `/connections` and a GitHub device sign-in (`/connections/:id/sign-in`, `/connections/sign-ins/:id`). Forge defaults and bodies are zod schemas, parsed at load. A pasted key or a sign-in's token is sealed and never returned |
| `src/terminal.ts` | `GET /agent-session/terminal` (P5.1): the websocket a terminal connects to. The Worker checks the upgrade, the session and its machine, and wakes a paused sandbox, then the User object relays the pty |
| `src/git.ts` | Git credentials in a sandbox (P4.1). Writes the git helper and one owner-only cache file per connection, through one exec. The raw token is never in the script text in plain form |
| `src/turns.ts` | Agent sessions and turns (P4.1, P5.2): `POST /machines/:id/sessions` (with its `policy`), `POST /agent-sessions/:id/turns`, and the SSE stream `GET /agent-sessions/:id/events` (`Last-Event-ID` resumes). The pump reads each turn's log and approval mailbox in the sandbox on the User object's alarm and stores the events, the requests and both offsets |
| `src/approvals.ts` | Approvals (P5.2): the hook's Claude Code settings and `POST /agent-sessions/:id/approvals`. The hook itself is `../src/agent/approval-hook.ts`, the text the local server places too. The answer is written into the sandbox, and refused once the hook's deadline has passed |
| `src/agents.ts` | The agent registry. `headless` says which agents run turns and where their login is. The policy-to-flag map is `../src/agents/claude-code/policy.ts`, shared with the local server |
| `src/account.ts` | `POST /auth/logout` (session) and `DELETE /account` (admin): mark deleting, destroy sandboxes, wipe the object |
| `src/settings.ts` | Settings as a zod schema. A missing or bad setting returns 500 and names it, never its value |
| `src/auth.ts` | `/auth/login`, `/auth/callback` (web, session cookie), `POST /auth/token` (CLI and desktop, PKCE, returns a token pair) and `POST /auth/refresh` |
| `src/workos.ts` | WorkOS AuthKit over plain `fetch`, with zod on its responses |
| `src/user.ts` | The `User` Durable Object, one per WorkOS user id: the `users` row, the `tokens` table, the session, turn and event tables, and the `jobs` table that the alarm runs. `alarm()` runs the due pump jobs and re-arms itself |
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
| `WORKOS_CLIENT_ID`, `WORKOS_API_KEY` | WorkOS client and API key |
| `PUBLIC_URL` | The Worker's public origin. The callback is `PUBLIC_URL/auth/callback` |
| `VAULT_KEYS` | JSON object of key id to base64 32-byte key |
| `VAULT_KEY_ID` | The key id that seals new values. It must be in `VAULT_KEYS` |
| `ENVIRONMENT` | `development`, `staging` or `production` |
| `GITHUB_APP_CLIENT_ID` | Optional. The GitHub App's Client ID for device sign-in. Without it a sign-in must name one |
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
npm test          # vitest under workerd, WorkOS mocked
npm run test:live -- e2b  # P7.1: one provider on a deployed Worker, for real; needs AGENTBASE_LIVE_URL, AGENTBASE_LIVE_TOKEN, AGENTBASE_LIVE_KEY
npm run typecheck
npm run dev       # wrangler dev --local, needs .dev.vars
```

## Rules this phase keeps

- A sign-in that fails (bad state, bad verifier, WorkOS refusal) writes nothing. The row is written only after WorkOS confirms.
- The user id comes from WorkOS. It never comes from the path. A WorkOS id with a `.` is refused, because the token
  format in phase 1.2 splits on it.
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
- Session reads (`GET /agent-sessions/:id/events`) use the `sessions:write` scope. No read-only session scope exists yet.

## Not verified here

- A live sign-in on WorkOS and a `wrangler deploy --env staging`. Both need the owner's WorkOS app and Cloudflare account.
  `wrangler deploy --dry-run --env staging` builds.
- Approvals on E2B (P5.2's staging checks): an ACP client gets a request and "allow" runs the tool, no answer denies and the turn
  continues, and a redeploy during a request loses neither. The tests use a fake sandbox that keeps the files.
- Claude Code's own reading of the hook's `--settings` on a real run. The shell quoting is checked, the CLI is not run here.
- Whether WorkOS accepts an any-port loopback redirect for the CLI. `/auth/token` validates the loopback form; WorkOS's
  own redirect check is not exercised by the tests.
