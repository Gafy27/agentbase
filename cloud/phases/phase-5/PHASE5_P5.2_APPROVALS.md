# P5.2 Approvals in the cloud

Status: implemented (2026-12-20). The staging checks under Done when have not run yet.
Depends on: [SPEC](../../SPEC.md) §7, [P4.1](../phase-4/PHASE4_P4.1_TURNS_EVENTS_AND_GIT.md).

## What is wrong today

Locally, approvals use files (`src/agent/approvals.ts`). The sandbox hook appends a request to the turn's mailbox and waits for
an answer file. The server's pump reads the mailbox and writes the answer by write-then-rename. No answer by the deadline is a deny,
enforced in the hook. On the Worker, nothing reads the mailbox.

## What we build

- The pump (P4.1) reads the mailbox by offset in the same transaction as the log. Each request is stored as an `approval_request` event.
- While a request is open, the pump ticks every second, so an answer is not held back by the slower interval.
- `POST /agent-sessions/{id}/approvals` writes the answer file through the driver's exec.

## Rules

1. The deadline is the hook's, in the sandbox. The control plane keeps no timer of its own.
2. An answer that arrives after the deadline returns 409 and writes nothing.
3. The mailbox offset is stored with the log offset.

## Done when

- An ACP client on staging gets an approval request, and "allow" lets the tool run.
- No answer within the deadline denies the call, and the turn continues.
- A redeploy while a request is open loses neither the request nor the answer.
