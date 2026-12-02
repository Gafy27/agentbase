# Phase 2 research index

Status: **draft** (2026-12-01). Research only; nothing here is a design decision.

**Objective:** know which provider features let a turn survive a worker crash and an idle sandbox stop costing compute.

**Exit criteria:** an agent can explain reattach, pause and stop behavior on E2B and Daytona from these notes, with a source for each claim.

**Locked defaults** (2026-12-01, owner, t473u, t484u): no durable runtime in v1; Postgres queue with skip-locked locking; record the sandbox before creating it; idle pause or stop after a grace period, resume on the next message.

**Open research:** Daytona latency, cost and reattach (P2.1 B-6, B-7); notifications through poolers (P2.1 B-5).

**Entrypoints and reading order:** the note below.

**Research order:** official provider docs on the live web.

| Note | Question | Status |
|------|----------|--------|
| [`CRASH_SAFE_TURNS.md`](CRASH_SAFE_TURNS.md) | Can a turn survive a worker crash, and a sandbox survive idle time, with only Postgres and provider features? | **draft** (2026-12-01) |
