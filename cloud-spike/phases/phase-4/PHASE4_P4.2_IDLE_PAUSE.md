# P4.2 Idle pause

Status: draft (2026-12-19).
Depends on: [SPEC](../../SPEC.md) §7, [P4.1](PHASE4_P4.1_TURNS_EVENTS_AND_GIT.md).

## What is wrong today

`src/session/idle.ts` decides when a machine is idle: no running turn, no hold, no change in tmux activity between checks,
past `timeout_minutes`. It runs on `setInterval` in the Node process and keeps its last readings in memory. Nothing runs it
on the Worker, so a cloud sandbox runs until the provider's own timer, if there is one.

## What we build

- The same check, run by a `Jobs` job, `idle`, in each User object. It is scheduled while any of the user's machines has a live sandbox.
- The readings it compares are stored in a `machine_activity` table, not in memory.
- When no machine has a live sandbox, the job is not scheduled again. A session start, turn or resume schedules it.

## Rules

1. The idle rules do not change. Only where the check runs and where its readings live.
2. An object that wakes after sleeping compares against the stored reading. Sleep counts as neither activity nor idleness.
3. A pause that fails is tried again on the next run.

## Done when

- The existing `idle.test.ts` cases pass with the readings in the table.
- A machine with a 2-minute timeout is paused at E2B a few minutes after its last turn ends.
- A user with no live sandbox has no alarm set.
