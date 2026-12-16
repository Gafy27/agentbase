# Cloud tier design

## In one paragraph

Ana opens the desktop app and clicks **Upgrade to cloud**. She signs in with GitHub or Google. From then on the app talks to an agentbase server we run, instead of the one on her laptop. That server is the same code as the open-source one. It already keeps every row under a `user_id`, creates machines through the provider adapters, runs agent turns, mints git tokens and gives each person Composio tools. The cloud tier adds three things: **sign-in** (the server learns the user from a Supabase JWT instead of one config token), **Postgres** (the store gains a second backend), and **operator keys** (we own the provider key, the Composio key and the git apps, so Ana brings none). Everything runs on Cloudflare except Postgres and KMS: a Worker is the public front door, and the server runs in a Cloudflare Container behind it, reachable only through that Worker. Self-hosted mode stays exactly as it is: SQLite, one token, no account.

```
Desktop (Tauri) ──HTTPS, Supabase JWT──▶ front Worker ──service binding──▶ box Worker + Container ──▶ Postgres (Supabase)
   keychain: Supabase refresh token       public                            private; runs the agentbase server       users, machines, connections, ...
                                          JWT check, rate limit             (Node, in a Cloudflare Container)
                                          secret writes (KMS Encrypt)       ├──▶ sandbox provider (e2b, operator's key) ──▶ machines
                                          OAuth callbacks, webhooks         ├──▶ Composio (operator's key)
                                                                            ├──▶ GitHub App / GitLab / Bitbucket
                                                                            └──▶ AWS KMS (Decrypt)
```

## 1. Two modes

| | Local (today) | Cloud |
|---|---|---|
| Server | On your computer | Ours, in a Cloudflare Container, private behind a Worker |
| Store | SQLite file | Postgres |
| Who is the user | The one row `init` makes | `sub` of the Supabase JWT (a UUID, used as `users.id`) |
| Auth | `config.token` | `Authorization: Bearer <Supabase access JWT>` |
| Provider key | Yours, in `sandbox_connections` | Ours, in the server's environment. The Providers tab is hidden |
| Git | Pasted tokens | GitHub App, GitLab OAuth, Bitbucket OAuth |
| Model login | Stored sealed on the server (`subscriptions`) | Same: stored sealed on the server (see 6) |

Local mode makes no request to the cloud. The desktop starts in local mode and switches only after a successful sign-in. Signing out deletes the keychain items and returns to local mode.

## 2. Sign-in

1. **Upgrade** opens the system browser on Supabase's OAuth page (GitHub or Google) with PKCE.
2. Supabase returns to the app's link scheme with a one-time code (valid 5 minutes, usable once).
3. The Rust shell exchanges it, keeps the refresh token in the OS keychain (`keyring` crate) and the access JWT in memory, and refreshes the JWT before it expires. The web view never sees either token; it already works this way for the local token (`apps/desktop/src-tauri/src/api.rs`).
4. The shell sends the JWT to the server. The server verifies it against the project's JWKS (issuer, audience, expiry) and takes `sub` as the user. On the first request it runs `INSERT INTO users (id, email) ... ON CONFLICT DO NOTHING`. No database trigger.

Setup notes: turn on asymmetric JWT signing keys when creating the Supabase project, or the JWKS is empty. On macOS the link scheme must be declared in the Tauri config. The scheme, Supabase URL, publishable key and server URL are app configuration, not constants.

Supabase is used for two things only: **Auth** and **a managed Postgres**. The desktop never talks to the database, and the server is the only database client, so there are no access policies, no Vault, no Storage. One lock is still required: the publishable key ships inside the desktop app and Supabase's data API serves the `public` schema by default. Turn the data API off (or keep the tables in a schema it does not expose), and enable RLS with **no policies** on every table as a second lock. Then the public key reads nothing.

## 3. Data

The schema is the one in `src/storage/schema.sql`. **No new tables.** Cloud adds one column, `users.email`.

| Need | Where it already lives |
|------|------------------------|
| Machines and their state | `machines` (creating, running, paused, destroyed) |
| Git connections, GitLab and Bitbucket refresh tokens, GitHub App installation | `connections`: `sealed` holds the secret, `details` holds the installation id and repositories, `broken` marks a revoked one |
| Tools enabled, Composio user id | `enabled_tools`, `composio_identities` |
| Agent sessions, turns, events | `agent_sessions`, `turns`, `events` |
| Sealed secrets | `subscriptions` and `connections`, sealed by the secrets module (section 6): each secret encrypted directly by AWS KMS, so the key is never in the database |

### The Postgres work (this is the real cost of the cloud tier)

The store is written against a small `Db` interface (`query`, `run`, `exec`, `transaction`) over `node:sqlite`. Moving to Postgres means:

1. **Make `Db` async.** `node:sqlite` is synchronous, and the code relies on it: `transaction` is "no other request can run between a transaction's statements". Every caller across about a dozen production files (`server.ts`, `turns.ts`, `interactive.ts`, `idle.ts`, `launch.ts`, `box.ts`, ...) becomes `await`. It is mechanical, but wide.
2. **Audit the 8 `db.transaction` calls** for read-then-write races that single-threading hid. Each gets a row lock (`SELECT ... FOR UPDATE`) or a constraint. The partial unique indexes (`machines_named`, `turns_one_running`) already protect the two that matter most.
3. **Portable SQL.** One dialect that both backends run, with a driver that turns `?` into `$1`. The 43 SQLite-only constructs change: `strftime` defaults to `now()`, `INSERT OR IGNORE` to `ON CONFLICT DO NOTHING`, `IS NOT 'x'` to `IS DISTINCT FROM`, `AUTOINCREMENT` to identity, `BLOB` to `bytea`, `PRAGMA` and `sqlite_master` removed.
4. **Real migrations.** `migrate()` today runs the schema file plus an `ADDED_COLUMNS` list of `ALTER TABLE`s. Replace it with numbered SQL files and a `schema_migrations` table, used by both backends.
5. **Test on both.** The existing suite runs against SQLite and against a Postgres service in CI.

No SQLite-to-Postgres data migration is built. Cloud users start empty, and local machines stay local (they are bound to the person's own provider keys). The schema is identical, so a one-shot copy script is small if anyone ever wants it.

Later option, not now: PGlite (Postgres in WASM) could replace SQLite in local mode and leave one dialect. Decide after step 3 above shows what the dual dialect costs.

## 4. Machines

The lifecycle is the one the code has: **creating, running, paused, destroyed.** The first draft's ten states, intents, leases, attempts and event kinds are dropped.

- The operator's provider is one name in server config (`cloud.provider`), **e2b** for the first version (owner's choice, 2026-12-16). Lizard is not used. The person picks an agent and a size from the config's size list, never a provider.
- Create is `POST /machines` as today. It is already idempotent: the same name and settings return the existing machine, other settings return 409. That is the idempotency key; no client-generated id.
- The server does the provider calls itself, inline, in the request or turn that needs them, as it does today. No job table, no provisioner process, no reconcile cron. Cloudflare hosts and fronts the server (see Hosting below) but does none of this work.
- Pause is user-driven plus the idle check that already pauses idle sandboxes on every provider (`src/session/idle.ts`). It must loop over all users.
- Nothing is deleted automatically. A paused machine costs disk, so the control is a per-user limit (`limits.machinesPerUser`, config), and the Machines tab shows how long each has been paused.
- Terminals, agent sessions and turns work exactly as in local mode. The first draft's "cloud has no terminal and no agent turns in phase 1" is dropped: a machine that cannot run an agent is not a product.

### What the server stops assuming (one user per process)

Found by reading `createServer`; each needs to become per-request or per-user:

| Today | Cloud |
|-------|-------|
| `const user = init(db)` makes the one user | User from the JWT, per request |
| `config.token` compared on every request and on the websocket upgrade | JWT check in both places |
| `idleCheck(db, session, user, config)` for one user | Loop over users with live machines |
| `agent.resume()` restarts running turns for one db | Same, over all users' running turns |
| `setRuntimeConfig(config)`, `holdMachine`, `commands` map: in-process state | Fine with one instance (below) |
| Device machines and `deviceByToken` | Hidden in cloud mode |

### Hosting: all on Cloudflare

Decided by the owner (2026-12-16): no boxd machine and no other host. The Node server runs in a **Cloudflare Container**, a Docker image started and controlled by a Durable Object, so it keeps its long-lived process, in-memory turn pumps and WebSocket terminal relay. Two Workers:

**Front Worker (public)**
- Verifies the Supabase JWT, applies rate limits (Cloudflare's WAF rules, on `POST /subscriptions` and the OAuth callbacks first), and forwards every other request to the box Worker over a **service binding**. HTTP, server-sent events and WebSocket upgrades (the terminal) pass through. Check streaming and the upgrade on the first build.
- **Owns the write side of secrets.** `POST` and `DELETE /subscriptions`, the GitHub install, GitLab and Bitbucket OAuth callbacks, and the GitHub webhook all end in a database write that carries a secret or a revocation. It seals the secret with `kms:Encrypt` and stores the ciphertext. Its AWS credential, a Worker secret, allows `kms:Encrypt` and nothing else.
- Reaches Postgres through Hyperdrive, as a database role that may write only the sealed columns, `hint`, `broken` and the `connections` rows. It cannot read a secret and cannot touch machines. (Alternative: Supabase's HTTPS API with a limited role. Decide at the first build.)
- Holds no state and runs no scheduled work. No job rows, Queues, KV or R2. Its secret-route request shapes are the box's own zod schemas, shared as a small package, so the two cannot drift.

**Box Worker and Container (private)**
- The box Worker has no route and no public name. Only the front Worker can call it, through the service binding. It owns one Container class (the agentbase server image) and one Durable Object name, so there is **one container**. The Durable Object is only the container's controller: it stores nothing.
- It holds the AWS credential that allows `kms:Decrypt` and `kms:Encrypt`, as a secret of the box Worker, and passes it into the container's environment at start. The front Worker has a binding to the box Worker but cannot read its secrets. That is why the encrypt/decrypt split holds on Cloudflare.
- The container still verifies the Supabase JWT itself (JWKS, cached), so it never trusts a header the front Worker adds.
- The container's disk is ephemeral, which costs nothing: every durable row is in Postgres. The container reaches Postgres directly on the Supabase pooler URL. Check outbound TCP from a container on the first build.
- **Keeping it awake.** A container sleeps after `sleepAfter` with no requests (default 10 minutes), and a turn pump makes none. A Worker cron trigger, once a minute, calls the box's health route through the Durable Object. That resets the timer, wakes a container that restarted, and lets `agent.resume()` carry on running turns. It is the only cron, and it does no reconcile work. The box is therefore always on, and billed for it. Pick the smallest container size that runs the server.
- **Scaling later.** One Durable Object name is one container. More containers, sharded by a hash of the user id, is a change of names, not a redesign. Not built now.

Cost and risk: two Workers to deploy (`wrangler`), one extra hop, and a product that was in public beta when I last checked (I could not confirm it is generally available). If Containers cannot do what the server needs, fall back to any host that runs Node 22.5 or later with a long-lived process, behind a Cloudflare Tunnel with Access.

### One instance, on purpose

Turn pumps, holds and terminal relays live in memory. So phase 1 runs **one container** (see Hosting above). The platform can restart it, and it comes back empty. Running turns resume on start (`agent.resume()` already does this), and the cron wakes it within a minute. Scaling out later means one container per user shard; that is a later problem and not designed here.

## 5. Git

Our own apps, minted per user (this fixed decision stays):

| Forge | Grant kept | What reaches the machine | Lifetime |
|-------|-----------|--------------------------|----------|
| GitHub | The App's private key (server env). `connections.details` holds the installation id and chosen repositories | Installation token, user `x-access-token` | 1 hour (from the response's `expires_at`) |
| GitLab | OAuth refresh token in `connections.sealed` | Access token, user `oauth2` | 2 hours (`expires_in`). A refresh invalidates the old pair |
| Bitbucket | OAuth refresh token in `connections.sealed` | Access token, user `x-token-auth` | 2 hours |

The code is mostly there: `src/connectors/github/app.ts` mints installation tokens and is unwired; the credential helper and per-forge cache files are in `src/connectors/git/sandbox.ts`; `src/ades/git.ts` already re-places tokens on a cadence. The cloud work is:

- **Wire the App in** and add GitLab and Bitbucket OAuth: authorize URL, callback, refresh.
- **Serialize refreshes.** GitLab's rotating refresh token means two concurrent refreshes break each other. Mint inside a transaction that holds `SELECT ... FOR UPDATE` on the connection row and writes the new refresh token before commit.
- **Refresh from the server, not the machine.** The server already drives every turn and already re-places logins and git tokens on a cadence. It re-mints a forge's token inside its margin (config, about 10 minutes) for any machine with a running turn or an attached terminal, and rewrites the cache file. The machine never calls back, so there is no machine token, no `git-token` route and no `GIT_TOKEN` variable. The first draft's per-forge-variable question disappears because the helper already chooses a token by host.
- **OAuth callback `state`**: signed with its own HMAC secret (a host secret, separate from KMS), expiring, single use, binds the user and forge.
- **Revocation**: the GitHub `installation` deleted or suspended webhook (HMAC-verified) and a desktop "disconnect" both set `connections.broken`. Tokens already on machines die within an hour. The next refresh pass drops that forge from the helper.
- **Branch prefix** for agent-created branches is an instruction to the agent, not enforcement. No forge scopes a token to a branch name.
- Public forges only (github.com, gitlab.com, bitbucket.org). Self-managed instances stay on self-hosted mode.

## 6. Secrets: sealed directly by KMS, and the model login

One module seals every secret the cloud stores: model logins and API keys (`subscriptions`), and git refresh tokens (`connections`). Provider keys and the Composio key are the operator's, in the server's environment, not in the database. Rules, set by the owner (2026-12-16):

- **The key never lives where the ciphertext lives.** The database holds ciphertext. The key is in AWS KMS and never leaves it. A database dump on its own decrypts nothing.
- **KMS encrypts the secret itself.** `kms:Encrypt` on the token, `kms:Decrypt` to read it back. No data keys, no AES code, no key cache. (Envelope encryption was in the earlier draft of this section and was dropped, 2026-12-16: it exists to handle plaintext larger than KMS accepts, and these secrets are not.)
- **Rotation is KMS's own yearly rotation.**
- **Only the private box decrypts** (Sealer and opener, below).

**The size rule.** `Encrypt` takes at most 4096 bytes of plaintext. A Claude Code long-lived setup token or an API key is about a hundred bytes. This repo's login files vary: a Claude login file here is 396 bytes and a Grok one is 3,429, close to the limit. A Codex login file holds JWTs and may exceed it; I could not check, because there is none on this machine. The module refuses a secret over 4096 bytes at write time with a clear error, and the Agents tab asks for a token or API key instead. It does not fall back to envelope encryption: the rule is the simplification.

### Shape

| Part | Detail |
|------|--------|
| Columns, added to `subscriptions` and `connections` | `scheme` (default `local_v1`, the existing single-key layout, so local mode and old rows are untouched) and `key_id` (the KMS key's ARN). `sealed` holds the KMS ciphertext blob. `subscriptions` also gets `hint` and `updated_at`. No `wrapped_dek` |
| Cloud writes | `scheme = 'kms_v1'`: `Encrypt` with the encryption context below |
| Read path | Switches on `scheme`. `local_v1` opens with the config key, `kms_v1` calls `Decrypt`, passing the stored `key_id` so the call is pinned to the expected key |
| Provider interface | `seal(plaintext, context)` and `open(blob, context)`. **`kms`: AWS KMS, used in cloud mode from the first day** (decided 2026-12-16; setup below). `env`: a key from a file, for tests and development only. Cloud mode refuses to start with it |
| No Supabase Vault | It is Postgres-and-Supabase-only SQL (breaks SQLite local mode and the portable-SQL plan), and the role that creates a secret can read all of them, so a public-facing writer could decrypt everyone. The ciphertext also lives in the row, so deleting a user cannot orphan it |
| Same code on both databases | The AWS SDK call in the app, `blob`/`bytea` columns |
| Tests and CI | The `env` provider, or a KMS emulator. No AWS account is needed to run the suite |

### Primary key and providers

`(user_id, provider)`, as `subscriptions` has it today: people use more than one agent. No `CHECK` on the provider: each agent names its own (`src/agents/registry.ts`), and a list in the DDL is the hardcoding the audit removed (`docs/HARDCODING_AUDIT.md`).

### API: write-only

The existing routes keep their names; the contract is what changes.

- Set (`POST /subscriptions`): the token or login in the **body only**. Never a query string, a header or a log line. Answers 204 and never echoes it.
- Read (list): `{ provider, hint, updated_at, expires_at, set }`. Never the value. The settings page renders from `hint` and never decrypts.
- Delete: removes the row.
- `hint` is computed on write, by the server: the last 4 characters of an API key, or the account label for a login blob (an e-mail or name from the file), never characters of a token. `sk-ant-…4f2a` is fine, a prefix of a JSON login is not.
- A login the agent CLI refreshed on the machine is written back by the box with the existing compare-and-swap (`updateSubscriptionSealed`), which seals the new value again. Without it, the stored copy goes stale as refresh tokens rotate. A long-lived setup token or an API key never rotates, so this write-back only matters for login files.

### Sealer and opener

The front Worker is the sealer: it encrypts what arrives from the internet and can never read it back. The box (the container, through the box Worker) is the opener: it decrypts only for the work it does (launch, turns, git refresh) and has no public address. Compromising the public side yields no stored secret. The two AWS identities are secrets of two different Workers, which Cloudflare allows (secrets belong to one Worker) and Supabase edge functions would not (project-wide secrets).

The box also encrypts (a login the agent refreshed on the machine is written back with the existing compare-and-swap, and a rotated GitLab refresh token is stored). So its identity allows `Decrypt` and `Encrypt`. Both interfaces are in the module (`seal`, `open`), so a process that needs only one is configured with only one.

### KMS setup

- One **symmetric** KMS key (`SYMMETRIC_DEFAULT`, AES-256) behind an alias such as `alias/agentbase-secrets`, with yearly rotation on. One region, next to the host. `key_id` stores the key's ARN, not the alias, so a repointed alias cannot silently change what opens a row.
- **Encryption context** on every call: `{ user_id, table, provider }`. KMS refuses to decrypt a blob under a different context, so a row copied into someone else's slot is useless. This is the best part of the design, and the context appears in the audit log. It is the only binding of a secret to its owner, since there is no separate authenticated data now.
- **Credentials.** Neither side is on AWS, so neither can use an instance role. The front Worker holds an `Encrypt`-only IAM credential as a Worker secret. The box Worker holds a `Decrypt` and `Encrypt` credential and passes it to the container. Anything that can read the container's environment can read it, so the container runs only our image. The box's credential is the one to protect: anyone who steals it can call `Decrypt` until it is revoked, but every call is in CloudTrail and revoking it needs no data change. Prefer short-lived credentials (IAM Roles Anywhere, or a token exchange) for the box over a static access key if the setup cost is acceptable. The Worker's credential can only seal, so a static key is acceptable there. Set a CloudTrail alarm on `Decrypt` volume and on any call from an unexpected address.
- **Cost and latency.** One `Decrypt` per login placement or git refresh, about tens of milliseconds, and cents per month at this scale. There is no cache: every open is a KMS call and appears in the audit log. Add one only if a measurement says to.
- **Outage.** If KMS is unreachable, a launch or turn that needs a login fails with a new named cause (`secrets_unavailable`), and running turns continue. Nothing is placed from a stale copy.
- Never grant `kms:Decrypt` to the Worker's identity. Never put either IAM credential in the database or the repo.

### Rotation

KMS's yearly rotation of the key's backing material is switched on and needs no work: old ciphertext keeps opening. Moving to a new KMS key (a leak, or a policy change) is `agentbase secrets rotate`: for each row whose `key_id` is not the current one, call `ReEncrypt` (the plaintext never appears in the process), then update `sealed` and `key_id` in a transaction with a compare-and-swap. Schedule deletion of the old KMS key only when no row names it. Deleting it loses everything it wrapped.

### The tests that prove it

If 1 to 3 fail, nothing else in the module matters. All run against SQLite and Postgres.

1. **A dump alone decrypts nothing.** Dump both tables, search the dump for a canary secret (a random string made for the run): zero hits. Open every row with no AWS credential: all fail.
2. **No cross-user reads.** Copy user A's row into user B: it does not open.
3. **Key separation.** The sealer's AWS identity cannot decrypt (call `Decrypt` with it, expect `AccessDenied`). The Worker's identity is a separate AWS identity from the box's, so this test is real from the first deploy. A second part: `Decrypt` with a different `user_id` in the encryption context fails at KMS. A third: a 4097-byte secret is refused at write.
4. **The API never returns the value.** `GET` and list answer without it. `POST` answers 204. A token in a query string or header is refused.
5. **Log canary.** Run a full create cycle with a random canary and search the server's logs, the host's logs, Postgres logs, stored `events`, error bodies and crash output for the canary's middle: zero hits. A failed statement can log its bound parameters, so check that `log_parameter_max_length_on_error` is 0 on the Supabase instance. The first 8 characters of a real token make a poor canary: they are shared with other keys, and login blobs all start the same.
6. **Rotation.** Move rows to a second KMS key: every row still opens, and the old key can be scheduled for deletion.

### Model login placement

Unchanged from the OSS server: the stored login is placed in the machine at launch and at each turn, and the refreshed one is read back and stored. The desktop sends it to the server's existing route; it is not kept in the keychain (only the Supabase refresh token is).

**Open risk, not a design question:** hosting other people's model-subscription logins on shared infrastructure may be against the model vendor's terms. Check the terms of each agent (Claude Code, Codex, Grok) before the second user signs up. API keys do not have this problem.

## 7. Tools (Composio)

Already built (`src/composio/`, `docs/composio.md`): one session per machine, MCP on, remote sandbox off, empty headers fail the launch, grants in `enabled_tools`, opaque `composio_identities`, tool ids mapped to slugs in config. Cloud changes: the Composio key is the operator's, in the server's environment, and tools are chosen in the desktop (done in `319ac92`).

**The one real security problem, B-1.** The session's MCP headers are the credential that created the session, and agentbase writes them into the agent's config on the machine. Composio's docs describe no credential limited to one end user or one session: a project key reaches the whole project, a user key the whole organization (read 2026-12-16, docs.composio.dev). The machine is a place the agent and any code it runs can read. With one person that is acceptable. With two, one machine can use the other's connected accounts.

Plan:
1. **Now, one user (the owner):** keep today's behavior. Use a scoped project key that can only execute session tools, and keep `composio.sessionLifetimeSeconds` short so sessions rotate.
2. **Before the second user:** the machine gets only a per-machine bearer and the MCP URL of our own server (`POST /mcp/:machine`). The server checks the bearer, adds the Composio header and forwards the request. The Composio key never leaves the server. It is about one route of pass-through code with no tool logic of its own, not the tool gateway that was deleted in `a07fdb1`. This reverses the fixed rule "no MCP gateway"; the owner approved it (2026-12-16) on the condition that it is built before the second user signs up. If Composio later offers a per-user credential, the route can go away.

## 8. Failure modes

| Event | What happens |
|-------|--------------|
| Provider down | The request fails with the existing `provider_down` cause. The machine record stays; retrying the same create is a no-op or finishes it |
| Server restarts mid-create | The request fails and the desktop retries; the same name is a no-op or finishes the create. Turns in flight resume (`agent.resume()`) |
| Composio down | Launch with tools fails with the existing Composio error. A machine whose person enabled no tools is unaffected |
| Paused for a week | Git tokens were minted per use, so the next turn mints new ones. A new Composio session is made when the stored one is past `composio.sessionLifetimeSeconds` (an estimate: sessions do not expire at Composio). The stored login is placed again at launch |
| Git token expires during a long run | The server re-mints inside the margin while a turn runs. If the server is down at that moment, git fails with the helper's message; the next push after recovery works |
| Worker down | The desktop shows the cloud as unreachable. Sandboxes keep running. Nothing is lost, and the desktop retries |
| Container restarted or asleep | In-memory turn pumps stop. The minute cron wakes it, `agent.resume()` carries running turns on from their stored offsets, and the idle check restarts. A terminal open at the time drops and reconnects |
| KMS unreachable or throttled | A launch or turn that needs a login fails with `secrets_unavailable`; running turns continue; nothing is placed from a stale copy |
| Database down | The server returns errors; running machines keep running; refreshes pause |
| Desktop refresh token revoked | The app asks the person to sign in again; machines keep running |

## 9. Build order

Each step lands on its own, with the suite green.

1. **Postgres backend** (section 3). Async `Db`, portable SQL, migrations, CI on both. Largest step; ships with no visible change.
2. **Secrets module** (section 6), before any real secret is stored: `scheme` and `key_id` columns, the `kms` and `env` providers, the 4096-byte rule, the write-only contract, and the six tests. It also stands alone in local mode with `local_v1` unchanged.
3. **Multi-user server.** `AGENTBASE_MODE=cloud`: JWT verification, `users.email`, per-user idle and resume loops, operator-owned provider and Composio keys, `limits.machinesPerUser`.
4. **Desktop cloud mode.** Upgrade, browser sign-in, deep link, keychain item for the refresh token, base-URL swap, hidden tabs, sign out. The Agents tab sends the login to the cloud server, as it sends it to the local one today.
5. **Git.** GitHub App first (wire the existing module, webhook, server-side refresh). GitLab and Bitbucket OAuth after, with the locked refresh.
6. **Front door and deploy.** Supabase project (asymmetric keys on, data API off, RLS on with no policies); the box Worker and Container, then the front Worker with JWT checks, rate limits, proxying and the secret routes, and the minute cron (section 4, Hosting); the KMS key and its two IAM identities (section 6). Done only when the box Worker answers nothing from the public internet, the front Worker's identity is shown unable to `Decrypt`, and a restarted container resumes a running turn.
7. **Before a second user:** the Composio pass-through (section 7); the model vendors' terms.

**Done when** the owner signs in from the desktop, connects GitHub, signs in to an agent, creates a machine on e2b, runs a turn that clones, commits and pushes, and an hour-long turn still pushes at the end. Nothing secret is in a table other than `sealed` columns, and the only model logins in the database are sealed.

## Not built

Job rows; Durable Object storage, Queues, KV and R2 (the Durable Object is only the container's controller); a boxd machine, Fly, Tunnels; a provisioner; leases and attempt counts; reconcile cron; sealed bootstrap table and public-key sealing; machine tokens; Supabase access policies, Vault, PostgREST and Storage; a second set of lifecycle states; billing, plans, teams, a web dashboard; moving existing local machines to the cloud; self-managed forges.
