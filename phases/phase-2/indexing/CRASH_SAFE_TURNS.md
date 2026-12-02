# Crash-safe turns without a workflow runtime

**Kind:** synthesis
**Source:** https://e2b.dev/docs/commands/background, https://e2b.dev/docs/sandbox/persistence, https://e2b.dev/docs/sandbox/metadata, https://www.daytona.io/docs/en/sandbox-management, https://code.claude.com/docs/en/headless, https://github.com/omnara-ai/omnara (all read 2026-12-01)
**Concerns:** Phase 2 objective; worker crash recovery and idle pause
**Verdict axis:** proposal
**Status:** draft

Tags: [S] stated in the cited source; [I] inference by this note.

**Question:** Can a turn survive a worker crash, and a sandbox survive idle time, using only Postgres and provider features?

## Answer in plain language

Yes, if the harness does not depend on the worker. E2B lets a command run in the background with its timeout disabled, keep running after the client disconnects, and be reattached from a different process by sandbox id and process id. E2B delivers live output only to the process that started the command, so it recommends writing output to a file that a reconnecting process reads. [S]

That gives the recovery shape: store the sandbox id and process id in Postgres, have the harness write its output to a file, and let any worker read the file from the last stored offset. The harness's own resume option covers the next message. [I]

For idle time, E2B pause keeps files and memory, keeps paused sandboxes indefinitely unless a paused retention is set, resumes in about a second and stops compute billing. Daytona container sandboxes cannot pause; stop keeps the filesystem and loses memory, and auto-stop defaults to 15 minutes of inactivity. [S]

## Why it matters for this project

The owner ruled out a durable runtime for v1 (t473u) and asked for idle pause and resume (t484u). These provider facts make both possible without one. [I]

## How it works

A worker starts Claude Code in the background with output to a log file and records the process id. It dies mid-turn. Another worker claims the message after the lease expires, connects to the sandbox, reattaches to the process id, reads the log from the stored offset, and finishes the turn. Ten minutes later the sweeper pauses the sandbox. The next message resumes it and runs Claude Code again with the stored session id. [I]

## Key findings and evidence

- E2B: default command timeout is 60 seconds and kills the process even in background; a timeout of 0 disables it; `commands.connect` reattaches by process id; `commands.list` finds running processes (background commands page). [S]
- E2B: pause takes about 4 seconds per GiB of RAM, resume about 1 second; paused sandboxes kept indefinitely by default, retention configurable from 1 hour to 100 years; auto-pause on timeout; continuous runtime cap 1 hour Hobby, 24 hours Pro, reset by pause (persistence page). [S]
- E2B: no compute charge while paused, killed or timed out (billing FAQ). Storage charge for paused sandboxes not stated. [S]
- E2B metadata is set at create and returned by listing, filterable (metadata page). [S]
- Daytona: container sandboxes stop with filesystem kept and memory lost; VM sandboxes can pause with memory; auto-stop default 15 minutes; auto-archive moves a stopped container's filesystem to object storage; auto-delete and wall-clock TTL exist; labels exist (sandboxes page). [S]
- Claude Code exits with 143 on SIGTERM and records no result for the turn (headless docs). [S]
- Omnara keeps every step in Postgres so any worker resumes after a crash (README). [S]

## Limits and unknowns

Daytona start latency, archive restore time and stopped-state cost were not found; Daytona reattach to a detached process from another client was not found (P2.1 B-6, B-7). Nothing was run.

## Research recommendation

**Recommendation:** adopt the file-plus-offset pattern and provider-native pause or stop; defer a workflow runtime.
**Considered:** DBOS for durable steps; adds a dependency v1 does not need for one-step turns.
**Why / consequences:** recovery depends on E2B's documented reattach; Daytona needs verification.
**Do not copy:** E2B's example of a 15-minute sandbox timeout as a fixed value; agentbase sets it from the agent's grace period.

## Technical references

### File map

#### P0 — read first

| File / source | What question it helps verify |
|---------------|-------------------------------|
| https://e2b.dev/docs/commands/background | Reattach and file output |
| https://e2b.dev/docs/sandbox/persistence | Pause, retention, latency |

#### P1 — implementation detail

| File / source | When to open it |
|---------------|-----------------|
| https://www.daytona.io/docs/en/sandbox-management | Stop, archive, labels, TTL |
| https://e2b.dev/docs/billing | Paused-state billing |
