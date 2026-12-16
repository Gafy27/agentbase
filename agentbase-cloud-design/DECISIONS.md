# Decisions

## The roast: what the first draft got wrong

1. **It designed a second backend for a server that already does the job.** The OSS server already puts `user_id` on every table, creates machines through nine provider adapters, runs turns, pauses idle sandboxes on every provider, mints git tokens (unwired) and gives each person Composio tools. The draft rebuilt all of that as a Worker, a job table, a provisioner, leases, attempts, eight cron jobs and ten machine states. Almost nothing in `src/` could be reused.
2. **The fixed decisions F2 and F3 created most of the questions.** "The Worker only inserts a job row" forced a provisioner, a sealed bootstrap, a job-row contract (Q1, Q2, Q3, Q10), inline-call exceptions (Q5, C12) and a machine token (P1.4 D3). Run the server in the cloud and all of those disappear.
3. **F8's "no PTY" removed the product.** It left Phase 1 with machines that cannot run an agent turn or open a terminal (Q11), while the code to do both already exists and is per-user.
4. **A real bug in "resend the model login on every resume" (Q4).** The agent CLI rotates its own refresh token on the machine. The keychain copy goes stale, and a resend would overwrite a working login with an old one. Moot now that the login stays sealed on the server (F7 dropped).
5. **Supabase RLS policies, Vault, PostgREST and Storage were all specified for a database the desktop never touches.** One server is the only client, so six policies guarded nothing. (RLS on with no policies is still needed as a lock against the public key.)
6. **18 open questions, none picked, for a design with no product code.** Most existed because the design was invented rather than read from the code.
7. **Process outweighed substance.** Pass numbers on every clause, a changelog table per spec, ADR stubs for decisions already made, three review rounds, "no code in docs" so the DDL needed an appendix and an apology. About 90 KB of text to say what fits in 12.
8. **The one thing it got right and buried:** Composio's MCP headers are a project credential that agentbase writes onto the tenant's machine (B-1). Still the only hard security problem. It is kept, shortened, and made decidable (DESIGN section 7).

## What happened to each fixed decision

| Id | Was | Now |
|----|-----|-----|
| F1 | Supabase for auth, Postgres and storage | **Kept, narrowed.** Supabase Auth plus a managed Postgres. No policies, Vault, PostgREST or Storage; data API off, RLS on with no policies |
| F2 | Cloudflare Worker as the API edge only | **Kept, reshaped** (owner, 2026-12-16). The front Worker is the public door: JWT check, rate limits, proxy, and the write side of secrets (`kms:Encrypt` only). A second, private Worker runs the server in a Cloudflare Container. No job rows, no reconcile cron, no Durable Object storage, Queues, KV or R2 |
| F3 | One provisioner container on Fly, polling jobs | **Dropped.** No provisioner, and no required host. One server in a Cloudflare Container does the provider calls inline. No boxd machine, no Fly |
| F4 | Lizard default; the adapter boundary stays | **Boundary kept.** Provider is one config name. **e2b** (owner, 2026-12-16). Lizard is not used |
| F5 | Composio is the only tool layer | **Kept** (already built). B-1: scoped key and one user now; MCP pass-through before the second user (owner approved, 2026-12-16) |
| F6 | Git is ours: GitHub App, GitLab OAuth, Bitbucket OAuth | **Kept** |
| F7 | Model credential never stored server-side | **Dropped** (owner, 2026-12-16). Sealed `subscriptions` in Postgres, now encrypted directly by KMS (DESIGN section 6). Check each model vendor's terms before user two |
| F8 | No vault, MCP gateway, tool OAuth, runner pool, PTY | **Mostly kept.** No vault, tool OAuth, runner pool. PTY exists and stays. The MCP gateway is reopened as a one-route pass-through, before the second user only (approved) |
| — | "Six tables" | **Dropped.** The existing schema, no new tables |

## Answers to Q1–Q18

| Q | Answer |
|---|--------|
| 1 Job row on machine or own table | Neither. No jobs: the server does the work in the request |
| 2 Ciphertext of the model login at rest | Yes, in `subscriptions` encrypted by KMS (F7 dropped). No bootstrap table |
| 3 Lease and attempt columns | None. No consumer to lease to |
| 4 Resend login on every resume | No. The server places the stored login and stores the refreshed one back, as OSS does |
| 5 Edge calling third parties inline | Yes, in the Worker, for the OAuth callbacks and webhook. They are short and write one sealed row |
| 6 Where GitLab and Bitbucket refresh tokens live | `connections.sealed`, encrypted by KMS the same way. No Vault |
| 7 Composio mapping as a seventh table | It is `composio_identities`, already in the schema |
| 8 Automatic idle pause | **Yes.** It exists (`src/session/idle.ts`); make it loop over all users |
| 9 Delete long-paused machines | **No.** Cap with `limits.machinesPerUser`; show pause age in the UI |
| 10 Anything consuming job rows | Moot. Machines really get created in week 1 |
| 11 Terminal and sessions in cloud | **Yes, same as local.** They are per-user already |
| 12 Client-generated machine id | No. The machine name is the idempotency key, as it is today |
| 13 How the `users` row is made | Upsert by the server on the first request, id = JWT `sub`. No trigger |
| 14 Owners write `tool_grants` through RLS | No. The server writes `enabled_tools` |
| 15 `GIT_TOKEN` with several forges | No `GIT_TOKEN`. The helper picks the token by host from per-forge cache files, as now |
| 16 Self-managed forges | Public forges only |
| 17 Composio credential reaching the project | Scoped key and one user now; pass-through route before the second user (approved) |
| 18 How the Worker reaches Postgres | Hyperdrive, as a role that writes only the sealed columns, `hint` and `broken`. The box uses a `pg` pool on the Supabase pooler URL |

Questions 3, 8, 10, 11, 14, 15 and 16 were also questions about the first draft's own machinery. The rest were answered by reading `src/`.

## Decided by the owner, 2026-12-16

1. **Provider:** e2b for the first version.
2. **Composio:** add the one-route MCP pass-through before the second user.
3. **Model login:** store it sealed, as the OSS server does.
4. **Secrets:** AWS KMS from the first day. The key never lives where the ciphertext lives. KMS `Encrypt` and `Decrypt` act on the secret itself, with no data keys (envelope encryption dropped, since these secrets fit in 4096 bytes), rotation is KMS's own, and only the private box decrypts (the Worker can only encrypt), with the encryption context binding each secret to its user. Built as a standalone module (DESIGN section 6). Supabase Vault is not used.
5. **Cloudflare:** kept, as the public front door, and the host too: the server runs in a Cloudflare Container behind a private Worker. No boxd (DESIGN section 4, Hosting).

## Still open

Not design questions, but things to do before the second user signs up:

- **Model-vendor terms.** Hosting other people's subscription logins (Claude Code, Codex, Grok) on shared machines may be against the vendors' terms. API keys avoid the question. Check before user two.
- **Cloudflare Containers fit.** In public beta when last checked, not confirmed generally available. Check on the first build: server-sent events and the terminal WebSocket through two Workers and a container, outbound TCP to Postgres, `agent.resume()` after a restart, and the always-on cost. If any fails, the fallback is a Node host behind a Tunnel (DESIGN section 4).
- **Worker to Postgres.** Hyperdrive with a restricted role, or Supabase's HTTPS API with a limited role. Decide at the first build.
- **The box's AWS credential.** Nothing is on AWS, so the box Worker holds a long-lived IAM credential for the KMS key. Choose short-lived credentials or a static access key, and set the CloudTrail alarm, before the first real user (DESIGN section 6, KMS setup).
- **KMS key deletion.** Deleting the key loses every secret it encrypted. Use the longest deletion waiting period and restrict `ScheduleKeyDeletion`.
