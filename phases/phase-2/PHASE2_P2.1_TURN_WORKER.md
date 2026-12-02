# P2.1 Turn worker: leases in Postgres, a log file in the sandbox, no orphans

Status: draft (architecture pass 2, 2026-12-02). Not reviewed. No D is BINDING. Gates Q8–Q9 open. Blockers B-5–B-7 open. Q22 (named-sandbox destroy) lives in P1.3.
Depends on: [P1.2](../phase-1/PHASE1_P1.2_STORAGE_AND_KEYS.md), [P1.3](../phase-1/PHASE1_P1.3_SESSION_API.md), [P3.1](../phase-3/PHASE3_P3.1_SANDBOX_ADAPTERS.md), [P3.2](../phase-3/PHASE3_P3.2_HARNESS_ADAPTERS.md); research [crash-safe turns](indexing/CRASH_SAFE_TURNS.md).

## Design explained

Each user message is one turn. A pool of identical, stateless workers takes turns from Postgres. A worker that takes a turn makes sure the session has a sandbox, starts the harness for that message, copies the harness's output into the event log, and sets the session to idle when the harness emits its final result. [pass 1]

Nothing about a turn lives only in a worker's memory. The worker claims the message with a lease that it renews while working. The harness runs detached inside the sandbox and writes its output to a log file there. The worker reads that file by byte offset and stores each line as an event keyed by its offset. If the worker dies, its lease expires, another worker claims the message, reattaches to the same sandbox and process, and continues reading from the last stored offset. No event is lost and none is stored twice ([D1](#d1--messages-are-the-queue-claimed-with-a-lease), [D3](#d3--the-harness-runs-detached-and-writes-a-log-file)). [pass 1]

Sandboxes never leak. The worker writes or reuses the sandbox row before it asks the provider for a machine and tags the instance with that row's id. A reconciler compares tagged instances at the provider with sandbox rows and destroys any instance whose row says it should not exist ([D4](#d4--the-sandbox-row-comes-before-the-provider-machine)). [pass 2]

When a turn ends, the session becomes idle, but the machine stays up until every session on that sandbox is idle and the sandbox's idle grace period has passed. Then the worker pauses it (E2B and InstaBox keep files and memory) or stops it (Daytona container sandboxes keep files). A new message to any session on that sandbox resumes the same machine. Each session's harness continues from its own files in its own working folder ([D5](#d5--idle-tracking-is-per-sandbox)). [pass 2]

## Context and scope

The owner ruled out a durable runtime for v1 and asked for a Postgres event log, a queue with skip-locked row locking, an idempotency key per step, and the sandbox id recorded before creation (t473u). Omnara uses the same shape: stateless workers, every step in Postgres, any worker resumes after a crash ([Omnara README](https://github.com/omnara-ai/omnara)). E2B documents reattaching to a detached command from another process ([E2B background commands](https://e2b.dev/docs/commands/background)).

## Goals and non-goals

**Goals**

- **G1 —** A worker crash at any point loses no event and repeats no side effect. [pass 1]
- **G2 —** No sandbox runs without a session that needs it. [pass 1]
- **G3 —** An idle session costs no compute, and resumes on the next message. [pass 1]

**Non-goals**

- Multi-step workflows, timers that span turns, human approval waits. These are where DBOS may help later.
- Running two turns of one session at once.

## Responsibilities and dependencies

| Part | Owns and hides | Caller-visible behavior | Depends on, and why |
|------|----------------|-------------------------|---------------------|
| Claimer | Lease columns on messages, skip-locked selection | Each pending message is worked by at most one live worker | Postgres |
| Turn runner | Ensure machine, start or reattach harness, tail log, finish turn | Events appear in order; session goes idle or failed | P3.1, P3.2, P3.3 |
| Idle sweeper | Grace-period timers per sandbox in Postgres, pause or stop calls | A sandbox is paused only when every session in it is idle | P3.1 |
| Reconciler | Provider listing by tag versus sandbox rows | Orphans destroyed; a lost named or ephemeral sandbox marks its remaining sessions failed | P3.1 |

## Decisions and rationale

### D1 — Messages are the queue, claimed with a lease

A worker selects one pending message with row locking that skips locked rows, writes its worker id and a lease expiry into the row, and commits. The row lock lasts only for that short transaction; the lease is what protects a turn that runs for minutes. The worker renews the lease every few seconds. A message whose lease expired is claimable again. [pass 1]

### D2 — Every side effect has an idempotency key

Creating a provider machine is keyed by the sandbox row (D4). Starting the harness is keyed by the message id: before starting, the runner checks the message row for a recorded process id and log path and reattaches if they exist. Storing an event is keyed by session, message and byte offset, enforced by a unique constraint, so re-reading a log range inserts nothing new. Finishing the turn is a conditional update from running to idle. [pass 1]

### D3 — The harness runs detached and writes a log file

The runner starts the harness as a background process with no command timeout, its output redirected to a per-message log file in the sandbox, and records the process id and path on the message. It then reads the file from the last stored offset in a loop until the process exits and the final result line is stored. Reading a file, rather than a live output stream, is what lets another worker continue: E2B delivers streamed output only to the process that started the command, and documents redirecting to a file for this reason ([E2B background commands](https://e2b.dev/docs/commands/background)). [pass 1]

### D4 — The sandbox row comes before the provider machine

For an ephemeral session, the runner inserts a sandbox row in state creating, then creates the provider instance with that row's id in metadata or labels, then records the provider's instance id. For a named sandbox, the row already exists; the first session that needs a machine does the same create, and any concurrent first-use waits on that row instead of creating a second instance. Later sessions skip create, resume the machine if it is paused, and start their own harness process in a new working folder named for the session, under a common workspace root. A crash between insert and create leaves either a row with no instance (the next runner finds the tagged instance or creates one) or a tagged instance the reconciler can match. E2B lists sandboxes with their metadata, Daytona supports labels, and InstaBox lists by metadata labels ([E2B metadata](https://e2b.dev/docs/sandbox/metadata), [Daytona sandboxes](https://www.daytona.io/docs/en/sandbox-management), [InstaBox SDK quick start](https://instabox.sh/docs/integrations/sdk-quickstart)). [pass 2]

### D5 — Idle tracking is per sandbox

When a turn finishes, the runner records an idle deadline on the sandbox, not on the session alone. The deadline uses the timeout from the sandbox record when the sandbox is named, or from the agent when it is ephemeral (P1.1 D7). The idle sweeper pauses the E2B or InstaBox instance, or stops the Daytona instance, only when that deadline has passed and every session on the sandbox is idle (none running, none with a pending turn). A single busy session keeps the whole machine up. The next message to any of those sessions resumes the same instance: E2B connect resumes a paused sandbox in about one second; Daytona start restarts a stopped one. Each harness continues its own conversation from its session files in its own working folder, so losing process memory on Daytona does not mix conversations (P3.2). Credentials stay per session: each harness process is given only its placeholder, and the model proxy binds the real credential for that session (P3.3). If the provider says the instance no longer exists, every remaining session on that sandbox becomes failed. Pause and stop facts: [E2B persistence](https://e2b.dev/docs/sandbox/persistence), [Daytona sandboxes](https://www.daytona.io/docs/en/sandbox-management). [pass 2]

| | E2B pause | Daytona stop (container) | InstaBox pause |
|---|-----------|--------------------------|----------------|
| Files kept | Yes | Yes | Yes |
| Process memory kept | Yes | No | Yes |
| Retention | Indefinite by default; optional paused retention of 1 hour to 100 years | Until the auto-archive and auto-delete intervals, if set; archived files move to object storage | Not read (P3.1 B-25) |
| Resume time | About 1 second; pausing takes about 4 seconds per GiB of RAM | Not documented (B-6) | Not read (P3.1 B-25) |
| Cost while paused or stopped | No compute billing; storage charge not documented (B-6) | Not documented (B-6) | Not read (P3.1 B-25) |

As a safety net, the runner also sets the provider's own idle feature (E2B auto-pause on timeout, Daytona auto-stop, InstaBox auto-pause of 5 to 30 minutes) a little later than the service's sandbox-level deadline, and extends that provider timeout whenever any session on the sandbox is running, so a dead sweeper still never leaves a machine running, and a provider auto-pause cannot fire while a sibling session is in a turn. [pass 2]

### D6 — Postgres notifications wake the API's streams

After storing events, the runner sends a Postgres notification on the session's channel. API servers listening on it re-read new rows for their open streams (P1.3 D2). [pass 1]

### D7 — No durable workflow runtime in v1

D1–D5 cover a single turn's crash safety. A runtime such as DBOS is deferred until multi-step orchestration exists. [pass 1]

## Invariants

- **L1 —** A provider instance exists only if a sandbox row for it exists and is not marked destroyed; the reconciler enforces this. [pass 2]
- **L2 —** At most one live lease exists per session. [pass 1]

## Unresolved questions and blockers

| Id | Assumption or unknown | Source or evidence gap | Affected decision / blocked work | Resolution needed |
|----|-----------------------|------------------------|----------------------------------|-------------------|
| Q8 | Host the API and workers as containers on a managed platform with hosted Postgres (proposed), or on Cloudflare Workers and Durable Objects | Owner wants no self-managed VMs (t474u); a Postgres queue with long-lived workers fits a container platform | D1, D6, P1.3 B-4 | Owner gate: A managed containers (for example Fly, Render, Cloud Run) plus hosted Postgres; B Cloudflare, rewrites the queue around Durable Objects |
| Q9 | Default idle grace period: 10 minutes (proposed) | E2B bills running seconds; Daytona's own default auto-stop is 15 minutes. For a named sandbox the timeout lives on the sandbox record | D5, P1.1 D7, P1.2 D6 | Owner gate: pick a default |
| B-5 | Whether Postgres notifications work through the chosen host's connection pooler | Transaction-mode poolers commonly break listening connections (inference, not checked) | D6 | Host docs; fallback is a short polling interval |
| B-6 | Daytona start latency after stop and after archive; storage cost while paused (E2B) or stopped (Daytona) | Neither documented in the pages read | D5 | Provider pricing pages or a measured test |
| B-7 | Whether Daytona can reattach to a detached process and read a file by offset from another process | Daytona documents background session commands and session listing, not reattach by another client | D3 for Daytona | Daytona process and log-streaming docs, or a test |

## Changelog

| Pass | Date | Status | Ids | Change | Rejected | Picked by |
|------|------|--------|-----|--------|----------|-----------|
| 1 | 2026-12-01 | draft | G1–G3, D1–D7, L1–L2, Q8–Q9, B-5–B-7 | First pass | D1: hold a row lock for the whole turn, keeps a transaction open for minutes. D3: read the live output stream, lost to a new worker. D5: kill and recreate idle sandboxes, loses the harness's session files | owner, t473u (Postgres queue, skip-locked, idempotency, record before create, no DBOS), t484u (idle pause and resume), t485u (InstaBox); D1–D3, D6 detail proposed by designer, not reviewed |
| 2 | 2026-12-02 | draft | D4, D5, L1 | Amendment: the sandbox row is first-class; first use creates the provider machine; later sessions share it in their own folders; idle pause waits until every session in the sandbox is idle; credentials stay per session | Pausing a shared machine when only one of its sessions goes idle | owner, t497u–t499u; designer, not reviewed |
