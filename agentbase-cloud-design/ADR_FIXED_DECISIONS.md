# ADR stubs for the fixed decisions

Status: draft. These decisions were fixed by the owner's brief (Instinct, relayed by Gabriel, 2026-12-15). Each stub records the decision, the main alternative and why it lost, and where the code disagrees ([CODE_CONFLICTS.md](CODE_CONFLICTS.md)). They are not re-opened here.

## F1 — Supabase for auth, Postgres and storage

All cloud state lives in one Supabase project: GitHub and Google sign-in, Postgres with row-level security, and storage. The rejected alternative was a separate auth vendor beside a managed Postgres (such as Neon), wired together by us. It lost because it puts two vendors and a user-sync job where one platform gives JWTs that RLS can read directly. The self-hosted SQLite store stays as it is for OSS mode. Supabase is only the cloud tier's store.

## F2 — Cloudflare Worker as the API edge only

The Worker verifies the Supabase JWT, validates, inserts a job row and returns, with one cron trigger for reconcile. It uses no Queues, Durable Objects, KV or R2. The rejected alternative was hosting the existing Node API server as the cloud API. It lost because that server holds long-running state (turn pumps, PTY relays) and one user's SQLite file, which is the opposite of a stateless edge. The exceptions this design needs (three inline third-party calls) are Q5.

## F3 — Provisioner: one container on Fly (deferred)

One container polls Postgres for jobs, calls the machine provider, writes the machine config and records the result. Gabriel deferred its design on 2026-12-15, and this design keeps only the job-row contract it will consume (P1.2 D5). The rejected alternative was doing provider calls inside the Worker. It lost because provider creates outlast a Worker request and F2 forbids Durable Objects to hold them.

## F4 — Lizard as the default provider; the adapter boundary stays (deferred)

The existing provider adapter (`src/sandbox/sandbox.ts`, `src/sandbox/adapter.ts`) stays the boundary, so other providers keep working. The rejected alternative was writing the cloud against one provider's SDK directly. It lost because it would strand the existing adapters and their tests. Note: the code has no Lizard adapter and no modal adapter today (CODE_CONFLICTS C2). Choosing and integrating the provider is deferred.

## F5 — Composio is the only tool layer

Tools come from Composio sessions exposed over MCP. The tool gateway, its placeholder substitution and its SSRF guard are deleted; the code already did this in `a07fdb1`. The rejected alternative was keeping the in-house gateway. It lost because every tool's API shape, auth flow and refresh would stay ours to maintain. The cost found in this design is that Composio's MCP headers are a project-scoped credential (B-1, Q17).

## F6 — Git is ours, not Composio's

Repository access uses our own GitHub App, GitLab OAuth application and Bitbucket OAuth consumer, minting short-lived tokens per machine (P1.4). The rejected alternative was Composio's git toolkits. It lost because git over HTTPS needs a credential helper and forge tokens on the machine, which a tool session does not provide, and because repository scope is a product promise we want to own.

## F7 — The model credential is never stored server-side

The desktop holds the model credential in the OS keychain and sends it with create (and resume, Q4). The provisioner injects it into the machine and discards it. The rejected alternative was sealing it server-side, as the OSS server does with its `subscriptions` table. It lost because a hosted multi-user store of model logins is a high-value target and a liability we do not need. The ciphertext-in-transit-storage reading is Q2.

## F8 — Not built: credential vault, MCP gateway, tool OAuth, tool runner pool, PTY infrastructure

These stay out of the cloud tier. The rejected alternative was building each where a feature seemed to want it. It lost because each one is a product of its own, and the vendors above (Supabase, Composio, the forges) already cover the need. The design consequences are:
- refresh tokens go in Supabase Vault (Q6);
- no proxy hides the Composio credential (Q17);
- cloud mode has no terminal (Q11).
