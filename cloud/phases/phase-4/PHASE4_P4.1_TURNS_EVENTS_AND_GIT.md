# P4.1 Turns, events and git credentials

Status: draft (2026-12-19).
Depends on: [SPEC](../../SPEC.md) §7, §10, [P2.1](../phase-2/PHASE2_P2.1_ROUTES_AND_ADAPTERS.md), [P2.4](../phase-2/PHASE2_P2.4_MACHINES_ON_E2B.md), [P2.5](../phase-2/PHASE2_P2.5_GIT_CONNECTIONS.md).

## What is wrong today

The local pump (`src/agent/turns.ts`) is a Node loop that sleeps between reads. A partial last line waits in its memory.
A Worker keeps no loop alive between requests, and a sleeping object loses memory.

## What we build

**Pump.** `POST /agent-sessions/{id}/turns` starts the run as it does today, then schedules a `Jobs` job, `pump:<turn_id>`.
Each tick:

1. Reads the run's log from the stored offset.
2. In one transaction, inserts the new events, stores the new offset and updates the turn's state.

The offset moves only past complete lines. A tick that fails leaves the offset where it was, and the next tick reads the same
bytes again. Event ids make the insert idempotent. When the turn ends, the pump stops and schedules the idle check (4.2).

**Events.** `GET /agent-sessions/{id}/events` is served as `text/event-stream`. Each event's `id:` is its sequence number.
It sends the events after `Last-Event-ID`, then pushes new ones to open streams, sends keepalive comments, and closes when the turn ends.

**Git.** At session start, the connected forges' tokens are opened and written to the sandbox's owner-only git credential cache
(mode 0600), through the driver's exec. Renewed tokens are written again by a job before the old ones end.

## Rules

1. A `SandboxGoneError` ends the turn at once. Five failed ticks in a row end it as `failed` with cause `pump`.
2. A reconnect with `Last-Event-ID` gets every later event exactly once.
3. The token is opened only in the object, and only for the write.

## Done when

- A turn on E2B through `wrangler dev` stores the same events the local server stores for the same prompt.
- Killing the object mid-turn (a redeploy) loses no events and duplicates none.
- `curl -N` on a running turn shows events as they arrive, and a reconnect resumes with no gap.
- A headless turn clones a private GitHub repository.
- No alarm is set once every turn has ended and the idle check has run.
