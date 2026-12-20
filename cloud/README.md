# agentbase cloud

The control plane on Cloudflare Workers. Phase 1.2: the Worker, its settings, WorkOS sign-in, and tokens with scopes. The spike in
`../cloud-spike` stays for reference.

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
| `src/terminal.ts` | `GET /agent-session/terminal` (P5.1): the websocket a terminal connects to. The Worker checks the upgrade, the session and its machine, and wakes a paused sandbox, then the User object relays the pty |
| `src/account.ts` | `POST /auth/logout` (session) and `DELETE /account` (admin): mark deleting, destroy sandboxes, wipe the object |
| `src/settings.ts` | Settings as a zod schema. A missing or bad setting returns 500 and names it, never its value |
| `src/auth.ts` | `/auth/login`, `/auth/callback` (web, session cookie), `POST /auth/token` (CLI and desktop, PKCE, returns a token pair) and `POST /auth/refresh` |
| `src/workos.ts` | WorkOS AuthKit over plain `fetch`, with zod on its responses |
| `src/user.ts` | The `User` Durable Object, one per WorkOS user id: the `users` row and the `tokens` table |
| `src/sealed.ts` | Cookie values sealed under the vault keys (AES-GCM), so the browser can read neither the state nor the session |
| `src/vault.ts` | AES-256-GCM on `node:crypto` (`nodejs_compat`), synchronous. The layout is the control plane's: iv, tag, ciphertext. Key ids are stored beside the blob, never in it |
| `src/log.ts` | The only log path. Every line passes `src/credentials/secret-scan.ts` before it is written |
| `src/db.ts` | The SQLite adapter from the spike, unchanged |

`wrangler.jsonc` holds the Worker name and bindings only. Routes, domains and settings come from the dashboard or
`wrangler secret put`.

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

Local: copy `.dev.vars.example` to `.dev.vars`. Deployed: `wrangler secret put <NAME> --env staging`, or the dashboard.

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
- A terminal's pty is one per session, shared by its clients. It is kept `PTY_KEEP_SECONDS` after the last client leaves, then closed. tmux keeps the session running. A session on another user's object is 404.
- Agent logins are validated as the file each agent keeps (`providers.ts`) before they are sealed. The Worker never reads a disk. A provider key in a message is written as `[redacted: <kind>]`.

## Not verified here

- A live sign-in on WorkOS and a `wrangler deploy --env staging`. Both need the owner's WorkOS app and Cloudflare account.
  `wrangler deploy --dry-run --env staging` builds.
- Whether WorkOS accepts an any-port loopback redirect for the CLI. `/auth/token` validates the loopback form; WorkOS's
  own redirect check is not exercised by the tests.
