# Phase 5 research index

Status: **draft** (2026-12-02). Research only; nothing here is a design decision.

**Objective:** know whether E2B, Daytona and InstaBox can host several concurrent harness processes in one sandbox, and which provider limits make one machine per session expensive or impossible, so the shared-sandbox design in [P5.1](../PHASE5_P5.1_SHARED_SANDBOXES.md) rests on documented behavior.

**Exit criteria:** an agent can name, per provider, how a background process is started, kept running, listed and killed, and what the plan limits on sandbox count are, each with a source and a date.

**Locked defaults** (2026-12-02, owner, t497u–t499u): shared sandboxes are in scope; sessions share one machine with a folder and a process each; idle pause is per sandbox.

**Open research:** P5.1 B-28 (narrowed, not closed), B-29–B-32.

**Entrypoints and reading order:** processes first, then limits.

**Research order:** official provider documentation on the live web, read 2026-12-02, plus the adapter source on GitHub main (HEAD fe26280) read-only. No provider call was made and no paid API was used.

| Note | Question | Status |
|------|----------|--------|
| [`CONCURRENT_PROCESSES_PER_PROVIDER.md`](CONCURRENT_PROCESSES_PER_PROVIDER.md) | Can each provider run several detached processes with their own folders in one sandbox, and what stays unknown? | **draft** (2026-12-02) |
| [`PROVIDER_SANDBOX_COUNT_LIMITS.md`](PROVIDER_SANDBOX_COUNT_LIMITS.md) | How many sandboxes can an account hold, and does a machine per session fit? | **draft** (2026-12-02) |
