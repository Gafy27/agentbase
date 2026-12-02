# P1.3 Session API and event stream: one chat, four states, a resumable stream

Status: draft (architecture pass 2, 2026-12-02). Not reviewed. No D is BINDING. Gates Q6–Q7 open. Blockers B-3 and B-4 open.
Depends on: [P1.1](PHASE1_P1.1_AGENT_SPEC.md), [P1.2](PHASE1_P1.2_STORAGE_AND_KEYS.md), [P1.4](PHASE1_P1.4_USERS_AND_AUTH.md); research [Brainbase and UAP](indexing/BRAINBASE_AND_UAP.md).

## Design explained

A session is one chat with one agent version. The API has only what v1 needs: apply an agent, list agents, start a session with a first message, send another message, stop the session, and read the session's event stream. The CLI (P4.1) is the only client, but nothing in the API is CLI-specific. [pass 1]

A session is always in one of four states. It is **running** while the harness works on a message. It becomes **idle** when the harness emits its final result for that message; after a grace period the worker pauses or stops the sandbox (P2.1), but the session stays idle, because a new message resumes the same sandbox and the same harness conversation. It is **stopped** after the user stops it; the sandbox is destroyed and no more messages are accepted. It is **failed** when the session cannot continue, for example when its sandbox is lost or its credentials are missing ([D3](#d3--four-session-states)). [pass 1]

The event stream is Server-Sent Events (SSE), a long-lived HTTP response that carries one event per message. Each event's id is its per-session sequence number from P1.2. A client that drops its connection reconnects with the last id it saw and receives every later event from Postgres, then live ones, with no gap and no duplicate ([D2](#d2--the-event-stream-is-sse-replayed-from-postgres)). [pass 1]

For example, the CLI starts a session with "List the repo's failing tests". The API stores the session and message and answers at once with the session id and status running, as Brainbase does ([post](https://brainbaselabs.com/blog/universal-managed-agents)). The CLI opens the stream and prints assistant text and tool calls as they arrive. When the turn ends, a status event says idle. The user types a follow-up; the session goes back to running on the same sandbox. [pass 1]

## Context and scope

Brainbase returns from session creation before the agent finishes, then lets the caller poll, append messages, or subscribe to an SSE stream; its statuses are running, success, fail, need_more_info and idle ([post](https://brainbaselabs.com/blog/universal-managed-agents)). The owner chose a smaller set: running, idle, stopped and failed (t484u). Brainbase's files API, machines API and previews are out of v1.

## Goals and non-goals

**Goals**

- **G1 —** A client can chat with an agent using six calls and one stream. [pass 1]
- **G2 —** A dropped connection never loses or repeats an event. [pass 1]

**Non-goals**

- Files, machines, previews, polling endpoints beyond reading a session's state, webhooks.
- Human approvals mid-turn and a "needs input" state.

## Responsibilities and dependencies

| Part | Owns and hides | Caller-visible behavior | Depends on, and why |
|------|----------------|-------------------------|---------------------|
| Agents resource | Apply and list | Apply returns name, version number and version id | P1.1 |
| Sessions resource | Create, read, stop | Create returns at once with id and status | P1.2 |
| Messages resource | Accept a user message for a session | Accepted only when the session is idle | P2.1 picks it up |
| Event stream | Replay from Postgres, then live tail | Ordered events with ids; resumes from an id | P1.2 events, P2.1 wake-ups |

## Decisions and rationale

### D1 — Six calls

Apply agent, list agents, create session (agent name or version id plus the first message), read session, send message, stop session. Create with a name resolves the latest version at that moment and pins it. Every call is authenticated as a user (CLI token or login-session cookie) or with an organization API key (P1.4 D6), and is scoped to the caller's org (P1.2 L2). Create and send take a client idempotency key, so a retried request never creates a second session or a second message. [pass 1]

### D2 — The event stream is SSE replayed from Postgres

The stream sends stored events after the client's last id, then waits for new ones. Wake-ups come from the worker through Postgres notifications (P2.1 D6); the stream always reads the rows, never the notification body, so a missed notification only delays an event. The stream ends when the session is stopped or failed. [pass 1]

### D3 — Four session states

| State | Entered when | Next |
|-------|--------------|------|
| running | A message is accepted | idle, failed, stopped |
| idle | The harness emits its final result for the message | running (new message), stopped, failed |
| stopped | The user stops the session | none |
| failed | The sandbox is lost, credentials are missing or rejected, or the harness cannot start | none in v1 |

A turn whose harness exits with an error but whose sandbox is healthy returns the session to idle with a turn-failed event, so the user can try again. Only conditions that make the session unusable lead to failed. Whether the sandbox is running, paused or stopped is machine state (P2.1), not session state. [pass 1]

### D4 — One message at a time

A message sent while the session is running is rejected with a conflict error. Queueing messages would need ordering and cancel rules that v1 does not need. See Q6. [pass 1]

### D5 — Stop ends the session

Stop cancels any running turn, destroys the sandbox and moves the session to stopped. There is no separate "cancel this turn" call in v1. See Q7. [pass 1]

### D6 — Events have a small normalized set plus the raw line

Kinds: message (user or assistant text, with partial text deltas when the harness sends them), tool call, tool result, turn started, turn completed, turn failed, and session status. Each event also keeps the harness's raw output line, so a later client can show detail the normalized kinds drop. Secret values are scrubbed before storage (P3.3). [pass 1]

## Invariants

- **L1 —** Event ids in a session are strictly increasing and never reused. [pass 1]
- **L2 —** A stopped or failed session never runs another turn. [pass 1]

## Unresolved questions and blockers

| Id | Assumption or unknown | Source or evidence gap | Affected decision / blocked work | Resolution needed |
|----|-----------------------|------------------------|----------------------------------|-------------------|
| Q6 | Reject a message while running (proposed), or queue it | Brainbase lets callers append messages; queue rules not documented | D4 | Owner gate: A reject, simplest; B queue, adds ordering and cancel rules |
| Q7 | Stop ends the session and destroys the sandbox (proposed), or stop only cancels the current turn | Owner asked for "stop" without detail (t477u) | D5, P4.1 | Owner gate: A end session, no leaks; B cancel turn, needs a separate end call |
| B-3 | Brainbase's exact status semantics and wire event shapes | Only the post was read; docs.brainbaselabs.com/api not read | D3, D6 (only if Brainbase compatibility is wanted) | Read the API docs |
| B-4 | Whether long SSE responses survive the chosen host's proxy timeouts | Depends on Q8 hosting choice | D2 | Host docs on idle HTTP timeouts; add a periodic comment line as heartbeat if needed |

## Changelog

| Pass | Date | Status | Ids | Change | Rejected | Picked by |
|------|------|--------|-----|--------|----------|-----------|
| 1 | 2026-12-01 | draft | G1–G2, D1–D6, L1–L2, Q6–Q7, B-3–B-4 | First pass | D2: WebSocket, needs a custom resume protocol; SSE has last-event-id built in. D3: Brainbase's five statuses, owner chose four (t484u). D4: queue messages, more rules than v1 needs | owner, t475u (API first, SSE), t477u (minimal: chat, stream, stop), t484u (states running, idle, stopped, failed); D1, D2, D4–D6 proposed by designer, not reviewed |
| 2 | 2026-12-02 | draft | D1 | Amendment: calls authenticate with a user credential or an organization API key (P1.4) | — | owner, t496u; designer, not reviewed |
