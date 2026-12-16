# P1.2 Machine lifecycle, job-row contract and reconcile cron

Status: draft
Depends on: [P1.1](PHASE1_P1.1_CLOUD_TIER_AND_DESKTOP_UPGRADE.md), [P1.3](PHASE1_P1.3_DATA_MODEL_AND_WORKER_API.md), [ADR_FIXED_DECISIONS.md](../ADR_FIXED_DECISIONS.md) F2, F3 (deferred), F5, F7

## Design explained

A cloud machine is one row in `machines`. Its `status` says where it is in its life, and every change of status is written as an event. The edge (Cloudflare Worker) never talks to a machine provider. It records what the person asked for as a **job row** and returns. A provisioner, designed later, will claim job rows, call the provider and move the machine forward. A cron trigger on the same Worker repairs what is stuck and enqueues periodic work.

Example: Ana creates a machine.
1. The edge validates the size against the configured list, then writes three things in one transaction: the machine row in `requested`, the job row, and a sealed bootstrap that holds her model credential encrypted to the provisioner's public key. It answers 202.
2. Later the provisioner claims the job, moves the row to `provisioning`, creates the provider machine and records `provider_machine_id`.
3. In `configuring` it writes the git credential helper, the Composio MCP entry and the credential, then marks the machine `ready` and deletes the bootstrap.
4. If the provisioner dies halfway, its lease runs out. The next claim picks the job up again, and because every step is idempotent it finishes rather than duplicating the machine.

Why: the edge stays a thin validator, as F2 requires. All durable state is in Supabase Postgres (F1). The provisioner stays a replaceable consumer with a written contract. The cost: until a provisioner exists, machines stop at `requested`, and the cron reports them as waiting instead of advancing them. [pass 1]

## Context and scope

The OSS states are creating, running, paused and destroyed (`src/storage/entities.ts`), and a single process drives them. In the cloud tier, the request path and the work path are separate processes, so every transitional state needs a lease and a crash rule. This unit fixes the states, the transitions, the job-row contract and the cron. Choosing the provider, the provisioner runtime and its claim loop are deferred by Gabriel (2026-12-15).

## Goals and non-goals

Goals:
- every state and transition, with its trigger and its crash rule;
- a job-row contract a future provisioner can implement without changing the edge;
- the reconcile cron's job list.

Non-goals (deferred):
- the provisioner process and its SKIP LOCKED loop;
- the provider choice and integration (Lizard default; e2b, modal, instabox);
- orphan discovery on the provider side.

## Decisions and rationale

### D1 — Machine states [pass 1]

| State | Meaning | Entered by | Left by |
|-------|---------|------------|---------|
| `requested` | Accepted, not yet claimed; no provider resource exists | Edge on create | Provisioner claim; edge cancel on delete |
| `provisioning` | Claimed; the provider create is in flight | Provisioner | Provider id recorded; failure |
| `configuring` | Provider machine exists; bootstrap being applied (git helper, MCP entry, model credential, tool list) | Provisioner after create, after a resume, or for a reconfigure intent | Bootstrap verified; failure |
| `ready` | Usable: running, MCP entry valid, git helper present | Provisioner | Pause, delete, reconfigure intent |
| `pausing` | Provider suspend in flight | Provisioner, on a pause intent | Suspend confirmed; failure |
| `paused` | Suspended; `paused_at` set | Provisioner | Resume intent; delete |
| `resuming` | Provider resume in flight | Provisioner, on a resume intent | Resume confirmed, then `configuring` |
| `deleting` | Provider destroy in flight | Provisioner, on a delete intent | Destroy confirmed or provider says gone |
| `deleted` | Terminal; `deleted_at` set; the row is kept for audit | Provisioner; edge for a never-claimed request | — |
| `failed` | Terminal for the current attempt chain; the last error is in events | Provisioner or cron after the attempt limit | Delete intent only |

### D2 — Transitions and triggers [pass 1]

1. none → `requested`. The person creates a machine; the edge inserts the machine row, its job row and its sealed bootstrap in one transaction.
2. `requested` → `provisioning`. The provisioner claims the job (deferred consumer).
3. `provisioning` → `configuring`. The provider returns a machine id; the provisioner writes `provider_machine_id` before doing anything else.
4. `configuring` → `ready`. The provisioner verifies that the MCP entry and git helper are in place, writes `machine_tools` and deletes the sealed bootstrap.
5. `ready` → `pausing` → `paused`. The person asks the edge to pause (or an idle policy does, Q8); the provisioner suspends.
6. `paused` → `resuming` → `configuring` → `ready`. The person asks to resume (the edge writes a fresh sealed bootstrap, Q4).
   - On the way through `configuring`, if `mcp_expires_at` has passed, the provisioner creates a new Composio session and rewrites the MCP entry before `ready` (F5).
   - It always mints a fresh git token (P1.4).
7. `ready` → `configuring` → `ready`. A reconfigure intent from the cron (tools changed, MCP horizon near, git connection revoked).
8. any non-terminal → `deleting` → `deleted`. The person deletes.
   - A row still in `requested` is cancelled by the edge directly to `deleted`, with a conditional update that only matches `requested`. That is race-free against a claim, which leaves `requested` in its own transaction.
9. any transitional → `failed`. The attempt limit is reached (configurable) or the error is not retryable (for example, the provider refuses the size).

### D3 — Sealed bootstrap: how the model credential reaches the machine without being stored in clear text [pass 1, pending Q2]

The edge encrypts the bootstrap with the provisioner's public key at request time. The bootstrap holds:
- the model credential;
- the agent name;
- the machine-scoped token the git helper uses to ask for fresh git tokens (P1.4 D3).

The edge stores only that ciphertext, beside the job row. The provisioner's private key is the only key that opens it. It is deleted when the machine reaches `ready` or `failed`, or when its TTL (config) passes, whichever comes first.

The machine receives the opened values in its bootstrap environment, and agentbase keeps no copy. This is the narrowest reading of F7 that still lets an asynchronous provisioner exist. Whether ciphertext at rest is acceptable under F7 is Q2.

### D4 — Crash rule for every transitional state [pass 1, pending Q3]

A claim sets a lease (config) and an attempt count. If the consumer dies, the lease expires and the job becomes claimable again. Each step is idempotent:

| State at crash | What the next claim does |
|----------------|--------------------------|
| `provisioning`, no `provider_machine_id` | Look the machine up at the provider by its machine-id tag before creating, so a create that succeeded but went unrecorded is adopted, not duplicated |
| `provisioning`, id recorded | Continue at `configuring` |
| `configuring` | Rewrite every bootstrap file; writes are whole-file replacements |
| `pausing` / `resuming` / `deleting` | Ask the provider for the machine's current state, then finish or skip the call; a destroy of a missing machine succeeds |

If the edge dies mid-request, the single transaction leaves either nothing or a complete row set. The desktop retries with the same client-generated machine id, which makes create idempotent (Q12).

The brief's `machines` columns have no lease or attempt columns. The proposed additions are Q3.

### D5 — The job-row contract a future provisioner consumes [pass 1, pending Q1]

The edge writes and the provisioner reads one job per requested transition. Whether the job is the `machines` row itself (status-driven) or a separate jobs table is Q1. Either way the contract is the same:

1. **Identity.** The machine id and an intent: create, pause, resume, delete or reconfigure. At most one open job per machine; a newer intent replaces an unclaimed older one (delete beats everything).
2. **Claim.** A claim is atomic, takes one unclaimed job or one whose lease has expired, sets the lease and the attempt count, and moves `status` to the intent's transitional state in the same transaction.
3. **Inputs.**
   - the machine row (provider, size, user);
   - the user's toolkit grants (`tool_grants`);
   - the user's live git connections (`git_connections`);
   - the sealed bootstrap reference (create and resume only).

   Nothing else: no model credential in clear text, no Composio key, no git token.
4. **Obligations.**
   - Record `provider_machine_id` immediately after create.
   - Tag the provider machine with the machine id.
   - Write one event per step (kinds in P1.3).
   - Create the Composio session with the P1.5 rules.
   - Mint git tokens with P1.4.
   - Delete the sealed bootstrap at `ready` or `failed`.
   - Set `paused_at` and `deleted_at`.
   - Release by setting the final status and clearing the lease.
5. **Errors.**
   - A retryable error releases the job with the lease cleared and the attempt count kept.
   - A non-retryable error, or reaching the attempt limit, sets `failed` and writes the reason as an event (never a secret).
6. **Configuration.** The provisioner reads these from config, not from the job:
   - lease length;
   - attempt limit;
   - backoff;
   - bootstrap TTL;
   - per-intent timeouts.

### D6 — Reconcile cron jobs [pass 1]

One Cloudflare cron trigger (F2). The schedule and every threshold are config. The cron changes rows and enqueues intents; it never calls a provider or Composio.

1. **Expired leases.** For a job whose lease has expired, clear the lease and write an event. If the attempt count has reached its limit, set `failed`.
2. **Unclaimed requests.** For a `requested` machine older than the configured wait, write a "waiting for provisioner" event once. After the configured cancel age, set `failed` and delete its bootstrap. Until a provisioner exists, this is the visible end of every create.
3. **Bootstrap scrub.** Delete sealed bootstraps that are past their TTL or whose machine is `ready`, `paused`, `failed` or `deleted`.
4. **MCP horizon.** For a `ready` machine whose `mcp_expires_at` is within the configured margin, enqueue a reconfigure. A `paused` machine is left alone; its resume handles it (D2 step 6).
5. **Tool drift.** For a `ready` machine whose `machine_tools` differ from its user's enabled `tool_grants`, enqueue a reconfigure.
6. **Revoked git connections.** For a `ready` machine whose user has a connection revoked after the machine's last configure event, enqueue a reconfigure, which removes that forge from the helper.
7. **Long-paused machines.** For a machine paused longer than the configured age, write an event. Whether to delete such machines automatically is Q9; the cron does not decide it.
8. **Event retention.** Delete events older than the configured retention, keeping the latest status event of every machine.

## Invariants

- **L1** The edge never holds a provider key, a Composio key, a git token or a clear-text model credential after its response is sent. [pass 1]
- **L2** At most one open job per machine. [pass 1]
- **L3** A machine is `ready` only if its MCP entry was written from a session that is not past `mcp_expires_at` and its git helper can mint. [pass 1]
- **L4** Every status change writes an event in the same transaction. [pass 1]

## Unresolved questions and blockers

| Id | Assumption or unknown | Source or evidence gap | Affected decision / blocked work | Resolution needed |
|----|-----------------------|------------------------|----------------------------------|-------------------|
| B-2 | Ciphertext of the model credential at rest until claim | F7 wording | D3 | Q2 |
| B-3 | Leases and attempts need columns the brief does not list | Brief column list | D4, D5 | Q3 |
| B-4 | The job row is the machine row or a separate table | "Six tables" versus "insert a job row" | D5 | Q1 |
| B-5 | No consumer exists, so every create ends at `requested` or `failed` | Provisioning deferred | End-to-end use | Q10 |

## Relevant cross-cutting concerns

- **Failure behavior:** [FAILURE_MODES.md](FAILURE_MODES.md).
- **Observability:** the event log is the audit trail and the desktop's status source.

## Changelog
| Pass | Date | Status | Ids | Change | Rejected | Picked by |
|------|------|--------|-----|--------|----------|-----------|
| 1 | 2026-12-15 | draft | D1–D6, L1–L4, B-2–B-5 | First architecture pass; provisioning left as a contract only | D3: the worker calls the provisioner synchronously (F2: insert a row and return). D3: the desktop sends the credential straight to the machine after it starts (needs a desktop-to-machine channel, which F8 does not build). D6: a cron that calls providers itself (that is provisioning, deferred) | F1–F8 owner brief; "forget the provisioning for now" (Gabriel, 2026-12-15) |
