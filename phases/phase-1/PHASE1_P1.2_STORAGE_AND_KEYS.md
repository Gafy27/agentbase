# P1.2 Storage, orgs and API keys: Postgres holds all control-plane state

Status: draft (architecture pass 3, 2026-12-02). Not reviewed. No D is BINDING. Gate Q5 open.
Depends on: [P1.1](PHASE1_P1.1_AGENT_SPEC.md), [P1.4](PHASE1_P1.4_USERS_AND_AUTH.md); research [Brainbase and UAP](indexing/BRAINBASE_AND_UAP.md), [open-source alternatives](indexing/OPEN_SOURCE_ALTERNATIVES.md).

## Design explained

One Postgres database holds everything the control plane knows: organizations, users, login sessions, CLI tokens, API keys, agents and their versions, sandboxes, chat sessions, messages and events. There is no second store and no cache in v1. Every API server and worker is stateless and reads and writes this one database, so any process can pick up any session after a restart. [pass 1]

Secret values are the one exception. Postgres stores secret names only; the values sit in a secret manager (P3.3). API keys, passwords, login-session verifiers and CLI tokens are stored as hashes, so a database leak does not leak working credentials ([D3](#d3--api-keys-are-org-scoped-and-stored-only-as-hashes); P1.4). [pass 2]

For example, when a developer applies a spec, the API checks their CLI token or an organization API key, finds the org, writes an agent row if the name is new, and writes a version row holding the canonical spec as JSONB beside the original YAML text. When they open a chat, the API writes a session row pointing at that version and a message row for the first message. If the agent names a sandbox, the session points at that org-scoped sandbox row; otherwise the worker inserts an ephemeral sandbox row. The provider machine is created on first use (P2.1). [pass 3]

## Context and scope

Omnara stores each agent's whole event log in Postgres and treats it as the agent's state, so any worker can resume after a crash ([Omnara README](https://github.com/omnara-ai/omnara)). Brainbase hangs the transcript, the event log and the machine off the session ([Brainbase post](https://brainbaselabs.com/blog/universal-managed-agents)). This unit names the entities and their ownership. Exact columns and indexes belong in the program pass.

## Goals and non-goals

**Goals**

- **G1 —** All control-plane state is in one Postgres database. [pass 1]
- **G2 —** A stolen database copy yields no API key, no password, no login-session or CLI-token value, and no secret value. [pass 2]

**Non-goals**

- SSO, MFA, Google sign-in, and roles beyond the organization's owner. How a second person joins is P1.4 Q19.
- Retention and deletion policies for events.

## Responsibilities and dependencies

| Entity | Owns | Caller-visible behavior | Depends on, and why |
|--------|------|-------------------------|---------------------|
| Org | Tenant boundary | Every other row belongs to exactly one org | Nothing |
| User | Email, password hash, org, owner flag | Created at signup with the org (P1.4) | Org |
| Login session | Hash of an opaque verifier, expiry, revoked time, user | Browser cookie; server-side revoke (P1.4) | User |
| CLI token | Hash of an opaque verifier, expiry, revoked time, user | Issued to the CLI; server-side revoke (P1.4) | User |
| API key | Hash, prefix for display, org, created and revoked times | Key shown once at creation; revoked keys fail at once; for machines (P1.4 D6) | Org |
| Agent | Org and name | Stable handle for `agent list` | Org |
| Agent version | Version id (hash), number, canonical spec as JSONB, original YAML text | Immutable once written | Agent |
| Sandbox | Org-scoped public id, provider, size, image, timeout, provider instance id, state, named or ephemeral | Listed and deleted through the API; the provider machine is created on first use (P1.3 D7, P2.1 D4) | Org |
| Session | Pinned version id, status, harness session id, sandbox id | One chat with one agent, on one sandbox | Agent version, Sandbox |
| Message | Session, author (user or agent), text, processing state | User messages double as the work queue (P2.1) | Session |
| Event | Session, sequence number, kind, normalized payload, raw harness line | Append-only; ordered per session | Session, message |

## Decisions and rationale

### D1 — Postgres is the only control-plane store

No Redis, queue service or blob store in v1. Work queueing, event fan-out wake-ups and leases all use Postgres features (P2.1). One store means one backup, one failure mode and transactions across entities. The cost is load on one database at scale, accepted for v1. [pass 1]

### D2 — Spec versions keep both forms

Each version row keeps the canonical JSONB (what the hash covers and what adapters read) and the original YAML text (what `agent list` and future `show` print back). Only the canonical form has meaning. [pass 1]

### D3 — API keys are org-scoped and stored only as hashes

A key is a random token with a short visible prefix. The database stores the prefix and a hash. The plain key is shown once. Every request resolves to exactly one org. v1 has no per-key scopes. Organization API keys are for machine use; people authenticate as users (P1.4 D6). [pass 2]

### D4 — Events are append-only with a per-session sequence

Each event gets the next sequence number in its session. Nothing updates or deletes an event. The sequence is the SSE event id in P1.3, so a client can resume exactly where it stopped. [pass 1]

### D5 — Signup creates the organization; an operator path remains as an escape hatch

Self-serve signup creates the user and the organization (P1.4 D2). That reverses pass 1, which kept signup out of v1. An operator can still create or repair an organization, issue an organization API key, clear a lockout, or set a new password hash, because v1 has no email-based password reset. [pass 2]

### D6 — A sandbox is a first-class, org-scoped row

A small sandboxes table holds each machine the org can reuse. A named sandbox has a public id unique in the org (Q23), plus provider, CPU, memory, optional image and idle timeout. Those fields are set when the record is created and do not change afterwards, so two agents cannot disagree about the shape of the same machine. The provider instance id is empty until first use. An ephemeral sandbox is the same kind of row, created for one session when the agent did not name an id, and is not listed as a reusable sandbox. The pass-1 "machine" row is this sandbox row: it is still written before the provider create (P2.1 D4), and it is what the reconciler matches. [pass 3]

## Invariants

- **L1 —** No secret value, plain password, raw login-session or CLI-token value, or plain API key is ever written to Postgres or to an event. [pass 2]
- **L2 —** Every row is reachable from exactly one org, and every API read filters by the caller's org. [pass 1]

## Unresolved questions and blockers

| Id | Assumption or unknown | Source or evidence gap | Affected decision / blocked work | Resolution needed |
|----|-----------------------|------------------------|----------------------------------|-------------------|
| Q5 | Implementation language: TypeScript (proposed) or Python | E2B, Daytona and Modal all document JavaScript or TypeScript SDKs ([E2B](https://e2b.dev/docs/commands/background), [Daytona](https://www.daytona.io/docs/en/sandbox-management), [Modal](https://modal.com/docs/guide/sandboxes)); E2B, Daytona and Modal also document Python | Every program spec | Owner gate: A TypeScript, one language for API, worker and CLI; B Python, CLI still needs packaging |

## Changelog

| Pass | Date | Status | Ids | Change | Rejected | Picked by |
|------|------|--------|-----|--------|----------|-----------|
| 1 | 2026-12-01 | draft | G1–G2, D1–D5, L1–L2, Q5 | First pass | D1: Redis for queue and fan-out, a second store to run and back up. D3: plain keys in the database, a leak gives working keys. D5: self-serve signup, out of v1 scope | owner, t472u (Postgres entities, secrets outside Postgres); D2–D5 proposed by designer, not reviewed |
| 2 | 2026-12-02 | draft | D3, D5, G2, L1, entity table | Amendment: users, login sessions and CLI tokens live in Postgres as hashes; signup creates the org (P1.4); operator path is an escape hatch. Self-serve signup is no longer rejected | Keeping v1 as API keys only, which the owner reversed (t496u) | owner, t496u (built-in login, no IdP); D5 rewrite proposed by designer, not reviewed |
| 3 | 2026-12-02 | draft | D6, entity table | Amendment: a sandboxes table is the first-class, org-scoped machine; the old machine row is this row; sessions point at a sandbox | Putting provider and size only on the agent when a shared id is named | owner, t497u–t499u; designer, not reviewed |
