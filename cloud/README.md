# agentbase cloud

The control plane on Cloudflare Workers. Phases 1 to 4.1: the Worker, settings, WorkOS sign-in, tokens with scopes, machines,
git connections, and agent turns with their event stream. The spike in `../cloud-spike` stays for reference.

## What is here

| Path | What it is |
|---|---|
| `src/index.ts` | The Worker: dispatch, `x-request-id`, and `{ error, request_id }` errors |
| `src/routes.ts` | The route table. The only place a route exists, and each entry carries its access rule |
| `src/access.ts` | The access rule per route (public, refresh, or a scope), zod-checked, and the 401 and 403 it returns |
| `src/tokens.ts` | Token format (`abs_`, `abr_`, `abk_`), scopes, lifetimes, and the SHA-256 hash. All of them zod schemas or named constants |
| `src/api.ts` | Scoped handlers: `/tokens` (admin) |
| `src/machines.ts` | `/machines` and its actions (create, pause, resume, check, delete, sessions), `/sandbox-providers`. A sandbox is created on first use. A cold User object reads each sandbox's state from E2B once |
| `src/e2b.ts` | The E2B driver. Its SDK loads on first use, so the test pool never imports it |
| `src/agents.ts` | The agent registry for `/agents`, with the names the local API uses |
| `src/providers.ts` | Provider keys (`/providers`, e2b only) and agent logins (`/subscriptions`). zod schemas for the bodies, the views and each login file. One read-only call checks a key before it is sealed |
| `src/connections.ts` | Git connections (P2.5): `/connectors`, `/connections` and a GitHub device sign-in (`/connections/:id/sign-in`, `/connections/sign-ins/:id`). Forge defaults and bodies are zod schemas, parsed at load. A pasted key or a sign-in's token is sealed and never returned |
| `src/git.ts` | Git credentials in a sandbox (P4.1). Writes the git helper and one owner-only cache file per connection, through one exec. The raw token is never in the script text in plain form |
| `src/turns.ts` | Agent sessions and turns (P4.1): `POST /machines/:id/sessions`, `POST /agent-sessions/:id/turns`, and the SSE stream `GET /agent-sessions/:id/events` (`Last-Event-ID` resumes). The pump reads each turn's log in the sandbox on the User object's alarm and stores the events |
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
| `PUMP_SECONDS` | Seconds between pump ticks for a running turn. Default 3 |
| `PUMP_MAX_FAILURES` | Failed ticks in a row before a turn ends as `failed` with cause `pump`. Default 5 |
| `STREAM_POLL_SECONDS` | How often an open event stream checks for new events. Default 1 |
| `STREAM_KEEPALIVE_SECONDS` | Idle seconds before a stream sends a keepalive comment. Default 15 |
| `MAX_PROMPT_BYTES` | Largest prompt a turn accepts. Default 65536 |

The five tunables are optional. A bad value fails settings with the name, like any other setting.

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
npm run test:live  # P2.4 against a deployed Worker and real E2B; needs AGENTBASE_LIVE_URL, AGENTBASE_LIVE_TOKEN, E2B_API_KEY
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
- Agent logins are validated as the file each agent keeps (`providers.ts`) before they are sealed. The Worker never reads a disk. A provider key in a message is written as `[redacted: <kind>]`.
- A turn runs `claude -p` in the sandbox with `bypassPermissions`, and the only accepted policy is `all`. The sandbox is the isolation. Approvals are P4.3.
- A turn's output is a log file in the sandbox. The pump reads only complete lines from the byte offset it last stored, so a partial line is never stored and a failed tick is retried with the same bytes (`test/turns.test.ts`).
- One turn runs at a time per session (409 while one runs). A new turn on the same session resumes the agent's conversation.
- Each turn's events are stored with increasing ids. `error` and `turn_end` are stored once per turn. The stream resumes from `Last-Event-ID` and closes when no turn is running.
- A turn ends as `failed` when the agent exits non-zero, when the sandbox is gone (`sandbox_gone`), or after `PUMP_MAX_FAILURES` failed ticks (`pump`).
- The git setup runs once per session start. The token is written to an owner-only cache file, and the git config holds only the helper.
- Session reads (`GET /agent-sessions/:id/events`) use the `sessions:write` scope. No read-only session scope exists yet.

## Not verified here

- A live sign-in on WorkOS and a `wrangler deploy --env staging`. Both need the owner's WorkOS app and Cloudflare account.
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
- Whether WorkOS accepts an any-port loopback redirect for the CLI. `/auth/token` validates the loopback form; WorkOS's
  own redirect check is not exercised by the tests.
