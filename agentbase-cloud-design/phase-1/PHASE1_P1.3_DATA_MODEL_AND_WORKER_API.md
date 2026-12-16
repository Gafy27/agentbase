# P1.3 Data model and edge API

Status: draft
Depends on: [P1.2](PHASE1_P1.2_MACHINE_LIFECYCLE.md), [ADR_FIXED_DECISIONS.md](../ADR_FIXED_DECISIONS.md) F1, F2, F5, F6, F7, [Schema appendix](appendix/SCHEMA_DDL.md)

## Design explained

All cloud state lives in one Supabase Postgres database (F1). The six tables in the brief carry it, keyed on the Supabase user id. No table holds a token, and no table is named after a provider. The desktop never writes to the database directly: it calls the edge, a Cloudflare Worker that verifies the Supabase JWT, validates the body, writes rows and returns. Row-level security still lets a signed-in person read their own rows, and denies everything else to the publishable key.

Example: Ana's desktop calls `POST /v1/machines` with her access JWT.
1. The Worker checks the JWT's signature against the project's JWKS, together with its issuer, audience and expiry.
2. It validates the agent and size against config, then writes the machine row, its job and its sealed bootstrap (P1.2) through the database's service role.
3. It returns 202 with the machine id.
4. Her desktop then polls `GET /v1/machines/:id` and the events route until the status is `ready` or `failed`.

The exact DDL, indexes and one RLS policy per table are in the [schema appendix](appendix/SCHEMA_DDL.md). The appendix is the only code-like content in this design, by Gabriel's explicit request. [pass 1]

## Tables (meaning, not DDL)

| Table | Holds | Key facts |
|-------|-------|-----------|
| `users` | One row per Supabase account: id (the auth user id), email, created at | Created on sign-up (Q13) |
| `machines` | One managed machine | `provider` is a registry name from config; `provider_machine_id` is the provider's opaque id; `status` is one of the P1.2 states; `size` is a size name from config; `mcp_url` and `mcp_expires_at` are the Composio endpoint and our rotation horizon (no headers stored); `paused_at` and `deleted_at` are set by transitions |
| `git_connections` | One forge account per user | `provider` is github, gitlab or bitbucket (the git registry's names). `credential_ref` points at where the forge credential lives: the installation id for the GitHub App, a Supabase Vault secret id for GitLab and Bitbucket refresh tokens (Q6). `revoked_at` is set on revoke or webhook |
| `tool_grants` | Which toolkits a user enabled | `toolkit_slug` is our toolkit id, mapped to a Composio slug in config (P1.5) |
| `machine_tools` | Which toolkits a machine's current MCP session was created with | Written at `configuring`; used for drift (P1.2 D6 job 5) |
| `events` | Append-only machine log: id, machine, kind, payload (JSON, never a secret), created at | Kinds below |

Event kinds (stable strings, extendable): `status.<state>` for each transition, `job.claimed`, `job.released`, `job.failed`, `provider.created`, `bootstrap.applied`, `mcp.session_created`, `mcp.rewritten`, `git.minted` (forge and expiry only), `reconcile.waiting`, `reconcile.lease_expired`, `reconcile.long_paused`. [pass 1]

Tables the design needs beyond the six, each an open question rather than a silent pick:
- the user to Composio user mapping (F5 requires it; Q7);
- the job and sealed-bootstrap storage (Q1, Q2);
- the lease and attempt columns (Q3).

## Decisions and rationale

### D1 — Writes go through the edge; RLS grants owners read-only [pass 1]

Every write uses the Worker's service-role connection after validation, and RLS policies give the authenticated owner read access to their own rows only. This keeps one validation boundary (F2) while letting the desktop read status without a custom route, if wanted later. Opening owner writes on `tool_grants` is Q14.

### D2 — Edge authentication [pass 1]

| Caller | Credential | Check |
|--------|------------|-------|
| Desktop in cloud mode | Supabase access JWT | Signature against the project JWKS (asymmetric keys must be enabled), plus issuer, audience and expiry; `sub` is the user id |
| A cloud machine's git helper | Machine-scoped token from the sealed bootstrap | Signature by the control plane's signing key, plus machine id, user id and expiry claims; the machine's status must be `ready` or `configuring` (P1.4 D3) |
| GitHub webhook | Webhook signature | HMAC with the App's webhook secret |
| OAuth callbacks | `state` parameter | A signed, expiring state that binds the user id and the forge, single use |
| Cron | Cloudflare scheduled event | Not reachable over HTTP |

## Edge route list [pass 1]

All paths are under `/v1`. "JWT" means the Supabase access JWT. Routes marked ⚑ call a third party inline, which goes beyond "insert a job row and return" (Q5).

| Method | Path | Auth | Purpose |
|--------|------|------|---------|
| GET | /v1/me | JWT | The signed-in user, and whether the mode's prerequisites (git, tools) are met |
| GET | /v1/catalog | JWT | Configured sizes, agents and toolkits the desktop may offer |
| GET | /v1/machines | JWT | The user's machines that are not deleted, with status |
| POST | /v1/machines | JWT | Validate agent, size and credential shape; insert machine (client-generated id, Q12), job and sealed bootstrap; 202 |
| GET | /v1/machines/:id | JWT | One machine and its status |
| GET | /v1/machines/:id/events | JWT | Events after a given id, for status polling |
| POST | /v1/machines/:id/pause | JWT | Enqueue a pause intent |
| POST | /v1/machines/:id/resume | JWT | Enqueue a resume intent with a new sealed bootstrap (Q4) |
| DELETE | /v1/machines/:id | JWT | Cancel a `requested` machine directly to `deleted`, else enqueue a delete intent |
| GET | /v1/git/connections | JWT | The user's forge connections, without credentials |
| POST | /v1/git/:forge/authorize | JWT | The forge's install or consent URL with a signed state |
| GET | /v1/git/:forge/callback | state | ⚑ Exchange the code (GitLab, Bitbucket) or record the installation (GitHub); write `git_connections` |
| DELETE | /v1/git/connections/:id | JWT | Set `revoked_at`; delete the Vault secret; the cron reconfigures affected machines |
| POST | /v1/machine/git-token | machine token | ⚑ Mint a fresh token for one forge of this machine's user (P1.4) |
| POST | /v1/webhooks/github | HMAC | Installation deleted or suspended: revoke the connection |
| GET | /v1/tools | JWT | Configured toolkits with the user's grants |
| PUT | /v1/tools/:toolkit | JWT | Enable a configured toolkit |
| DELETE | /v1/tools/:toolkit | JWT | Disable it |
| POST | /v1/tools/:toolkit/connect | JWT | ⚑ The Composio connect link for this user and toolkit |
| (cron) | — | scheduled | Reconcile, P1.2 D6 |

## Invariants

- **L1** No table has a column holding a token, key or clear-text credential. Sealed bootstrap ciphertext, if accepted (Q2), lives in its own short-lived storage and never in these six tables. [pass 1]
- **L2** Every user-owned row is reachable by RLS only through `auth.uid()` ownership, directly or through the owning machine. [pass 1]
- **L3** The Composio user id appears only in its mapping table and is never a foreign key (F5). [pass 1]

## Unresolved questions and blockers

The open items are Q1–Q3, Q5–Q7, Q12–Q14 in [OPEN_QUESTIONS.md](../OPEN_QUESTIONS.md).

## Changelog
| Pass | Date | Status | Ids | Change | Rejected | Picked by |
|------|------|--------|-----|--------|----------|-----------|
| 1 | 2026-12-15 | draft | D1–D2, L1–L3 | First pass; DDL in the appendix | D1: the desktop writes through PostgREST with RLS (two validation boundaries). D2: shared-secret machine auth (would need a stored secret per machine, a token column) | F1–F8 owner brief |
