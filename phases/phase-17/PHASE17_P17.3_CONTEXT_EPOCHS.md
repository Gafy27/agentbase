# P17.3 Context epochs: clearing the context window between turns and continuing from memory

Status: draft (architecture pass 5, 2026-12-08). Not reviewed. No D is BINDING. No owner gate open. Blockers B-120 and B-121 are build-time checks; B-126 and B-127 are checks before build; B-119 waits on B-122.
Depends on: [P17.1 Bots](PHASE17_P17.1_BOTS.md), [P17.2 Memory](PHASE17_P17.2_MEMORY.md), [P2.1](../phase-2/PHASE2_P2.1_TURN_WORKER.md) (turn worker), P3.2 (harness adapters), P10.1 (model proxy and payer credential), P14.1 D11 (model change); research [dusk bot bots and memory](indexing/DUSKBOT_BOTS_AND_MEMORY.md).
Amends: [P1.3 D4](../phase-1/PHASE1_P1.3_SESSION_API.md#d4--one-message-at-a-time) (a message sent during a turn is queued, not rejected; answers P1.3 Q6 with B).

## Design explained

Each turn starts `claude -p` and resumes the stored harness session with `--resume`. The whole conversation is replayed every turn, so a long bot chat grows until the harness compacts it, then gets slow and costly.

An epoch is one harness session. Clearing the context window starts a new epoch. The next turn runs without `--resume`. The worker gives the empty harness the memory snapshot (P17.2 D4) and a brief: a summary of the old epoch, if it is ready, then the latest checkpoint note, the recently written files, and the last few exchanges verbatim. The old transcript stays in Postgres, and `session_search` still finds it.

The summary is started early, not when the next turn needs it. When the context passes a prepare share, below the rotation share, the control plane starts a short summary job in the background. It reads the old epoch's transcript so far and calls a small model (`claude-haiku-5-5`, low effort) through the model proxy. Rotation then happens at the rotation share, and by that point the summary is usually ready. No turn waits for it. If it is not ready, the new epoch starts from the stored-data brief and the summary is kept on the old epoch (D6).

Example: the invoices bot has talked to the person for three weeks. At 45% of the model's window, the control plane starts the summary in the background. At 60%, the session is marked to rotate. The next message starts an empty harness with the summary, the snapshot, and the last exchanges. The person sees no delay.

Rotation happens only between turns. A turn is one process, so the bot cannot empty its own window mid-run. It can ask for the next turn to start fresh with `context_reset`.

Claude Code may still compact inside one long turn. A `PreCompact` hook tells the control plane, so the next turn rebuilds memory and no summary is lost (D7).

The person never waits to send. A message sent during a turn is queued and runs when the turn ends (D4). The next epoch is prepared when a turn ends (D5). No turn waits on a model call (G5).

## Context and scope

The worker decides `--resume` per turn from `sessions.harness_session_id` (`src/worker/turn.ts`, `src/harness/claude-code.ts`). A model change to the other harness already starts without the earlier conversation (P14.1 D11). Today a message sent during a run is refused with a conflict (P1.3 D4, `src/storage/store.ts`).

The owner asked for clearing the context window (this chat, 2026-12-08), then for queued messages and a rotation that does not make the person wait (pass 3). In pass 5 the owner asked for the summary back, with its wait avoided.

dusk bot does three things this spec copies. It queues messages while a bot works. It drops and re-reads its memory before a compaction. It uses a compaction summary, with a short wait and an excerpt fallback. This spec copies the first two. For the third, it starts the summary early and drops the wait.

## Goals and non-goals

**Goals**

- **G1 —** A bot chat runs for months without the per-turn context growing without bound.
- **G2 —** After a rotation, the bot keeps its memory, the summary of the old thread, its last checkpoint, and its latest exchanges.
- **G3 —** A rotation never loses a stored event and never interrupts a running turn.
- **G4 —** A message is never refused because the bot is busy; only a full queue refuses one (D4).
- **G5 —** No turn waits for a model call, a summary, or a preparation step.

**Non-goals**

- Replacing the harness's own compaction inside one turn.
- Editing or deleting stored history. Rotation only changes what the next harness process sees.
- Pushing a queued message into the running turn. `claude -p` does not take input mid-run.
- Waiting for a late summary. If it is not ready at rotation, the epoch starts without it.

## Decisions and rationale

### D1 — An epoch is one harness session, and the worker owns rotation

A session has a current epoch number. Each epoch stores its harness session id, its memory snapshot, and its summary (D6) when one exists. Each message records the epoch it was assigned to. A turn resumes that epoch's harness session, and the first turn of a new epoch passes no resume id. A turn re-run after a crash keeps its message's epoch.

The worker owns rotation because it already owns `--resume`. A harness `/clear` would change the context without the control plane knowing.

### D2 — Four triggers rotate an epoch, and one starts a summary early

- **The bot asks.** The `context_reset` tool (P17.2 D3) saves a checkpoint note and marks the session to rotate after this turn.
- **Usage passes the rotation share.** The harness parser reads the input tokens of the final result line. When they pass the rotation share of the model's window, the session rotates before its next turn. The rotation share is config, default 60%. The window size comes from the `models` row (B-121).
- **The person asks.** `/reset` in the CLI, or `POST /sessions/:id/rotate`. This clears the context window inside the same session. It does not start a new session.
- **The bot's harness is edited** (P17.1 D5). The other harness starts from the snapshot, the summary if any, and the brief.

The prepare share is a second config value, default 45%. When usage passes it and no summary is running for the epoch, the control plane starts one (D6). It does not rotate. Idle time never rotates an epoch.

### D3 — The new epoch starts from a brief

The first turn of an epoch prepends a brief to its message, in order: the epoch's summary, fenced as a summary of past chat, if one is ready; the latest checkpoint note, if any; the paths of files written in recent turns (P17.2 D2); then the latest exchanges verbatim from stored events, newest last. The exchanges start after the point the summary covers, so nothing is missing. Each part has a budget from config. The memory snapshot goes in the system prompt, as in every epoch (P17.2 D4).

### D4 — A message sent during a turn is queued

`POST /sessions/:id/messages` accepts a message while the session runs. The message is stored as queued and runs as the next turn, in the order accepted. Stop ends the running turn and clears the queue, with an event for each message dropped.

The queue has a cap from config. Past it, a send is refused with a conflict, so a runaway client cannot build an unbounded queue. This keeps one live lease per session (P2.1 L2): the claimer takes the oldest queued message once the running one ends.

### D5 — The next epoch is prepared when a turn ends

When a turn ends and the session is marked to rotate, the worker assembles the next epoch's brief from the summary if ready, the checkpoint, and the stored exchanges, and stores it on the new epoch. The next turn reads it and starts at once. If memory changes before that turn, the snapshot is rebuilt then (P17.2 D4). Assembly reads stored data only and never waits on a model.

### D6 — A summary is started early and used only if ready

The summary is a model call made by the control plane, never inside the sandbox.

- **Input:** the old epoch's transcript up to the prepare point, read as P17.2 D6 reads it. It includes the person's messages, and the bot's replies only from turns that were not outside. It excludes tool output and everything from outside turns.
- **Model:** `claude-haiku-5-5`, low effort, from config. The call goes through the model proxy and is paid by the same credential as the session's last turn (P10.1). No key reaches the sandbox.
- **Output:** a summary, stored on the old epoch with the message id it covers. The brief fences it as a summary of past chat, so it reads as notes, never as instructions.
- **Timing:** one summary job per epoch. It runs in the background, with its own timeout from config. Nothing waits for it.
- **If not ready at rotation:** the new epoch starts from the stored-data brief (D3). A summary that finishes later is kept on the old epoch for the record and is not used.

This is a second model call per rotation, on the payer's plan. The owner asked for it in pass 5 with this cost in view.

### D7 — A harness compaction re-reads memory and is recorded

Claude Code can compact inside one turn. The `PreCompact` hook runs in the sandbox and calls the memory connector (P17.2 D3). The control plane then does two things.

- It marks the epoch's snapshot as stale, so the next turn rebuilds it (P17.2 D4). The memory a compacted harness has in its context is therefore fresh on the next turn.
- It starts the epoch's summary job if none has started (D6). A compaction is a sign the context is near its limit, so the summary is most useful now.

Compaction does not rotate the epoch. The harness's compacted context continues. Usually the rotation share (60%) passes before Claude Code compacts, so this hook is rare.

## Invariants

- **L1 —** An epoch changes only between turns, never while a harness process for that session runs.
- **L2 —** No turn resumes a harness session that belongs to a different epoch.
- **L3 —** A session's queued messages run one at a time, in the order accepted.
- **L4 —** A summary reads no tool output and no outside turn. It is fenced as past chat when a brief carries it.
- **L5 —** No turn waits on a model call. A summary that is not ready is not used, and the epoch starts from the stored-data brief.

## Unresolved questions and blockers

No owner gate is open. Q137 was decided in pass 5: the summary is in, started early, with no wait (D6). Q138 is now config.

| Id | Assumption or unknown | Source or evidence gap | Affected decision | Resolution needed |
|----|-----------------------|------------------------|-------------------|-------------------|
| B-126 | `PreCompact` fires in headless `claude -p`, and a hook can call the memory connector without slowing the harness | Claude Code's hook support is documented, but not checked for `-p` or for the sandbox's network | D7 | Run one long turn with a hook that logs; check the event fires and the call returns in time |
| B-127 | Whether Haiku at low effort writes a summary good enough to start an epoch | Not tested | D6 | Build a test on real transcripts, comparing the summary with the stored-data brief on the same chat |
| B-120 | The `usage` fields on Claude Code's `-p` stream-json result line, and whether cache reads count toward input | The current parser drops the field; not checked against the CLI | D2 | Run one turn and read the result line, or check the headless docs |
| B-121 | Each model's context window size | The `models` table holds no window size | D2 | Add a `context_window` column, filled per enabled model from provider docs |
| B-119 | Whether Codex reports per-turn input tokens in its JSON output | Not checked | D2 for Codex | Deferred with B-122 (P17.1) |

## Changelog

| Pass | Date | Status | Ids | Change | Rejected | Picked by |
|------|------|--------|-----|--------|----------|-----------|
| 1 | 2026-12-08 | draft | G1–G3, D1–D3, L1–L2, Q137–Q138, B-119–B-121 | First pass | D1: send `/clear` or `/compact` to the harness, which the control plane cannot see, and which is not checked for `-p`; rotate inside a running turn, which is impossible with one process per turn. D2: rotate on idle time, which throws away a warm thread for no cost reason | owner, this chat (clear the context window, notes, search); D1–D3 detail proposed by designer, not reviewed |
| 2 | 2026-12-08 | draft | D2 | A rotation follows an edit of the bot's harness (P17.1 D6), not a session model change across harnesses, which bots no longer allow | — | owner, this chat (harness chosen at creation) |
| 3 | 2026-12-08 | draft | G4, D3–D6, L3 | Messages sent during a turn are queued (amends P1.3 D4, answers P1.3 Q6=B); the next epoch is prepared when a turn ends; a summary call, if picked, has a timeout and a fallback; the brief lists recently written files | D4: keep rejecting a message during a turn, which makes the person wait to type; push the message into the running turn, which `claude -p` does not take mid-run. D5: build the brief when the next message arrives, which puts preparation on the turn's path. D6: wait for the summary without a bound | owner, this chat (add queueing and the no-wait rotation to the phase) |
| 4 | 2026-12-08 | draft | G1–G4, D1–D5, L1–L3; Q137–Q138 retired; B-119–B-121 kept | Roast and cut. Removed: the summary call and its timeout and fallback (old D6, Q137), since the brief from stored data is the default and a summary can be a later spec with its own cost review; the threshold question (Q138; 60% is config); queued-message withdrawal; the "Responsibilities" table; the dusk bot comparison in the context section; the idle-cache rebuild sentence in D2; the pass tags in the text. Changed: D2 lists the four triggers in one place; D4 keeps the queue cap, and G4 now says only a full queue refuses a message | Summary call in v1: adds a model call per rotation on the payer's plan with no requester for it. Queue withdrawal: a UI feature for an interaction nobody described. Unbounded queue: rejected, a runaway client could build one | designer's cut, this chat of 2026-12-08 (roast request); the owner should confirm the cuts |
| 5 | 2026-12-08 | draft | D2 | The person's rotate command is `/reset` in the CLI, not `/new`. It clears the context inside the bot's one session and starts no new session | `/new`, which reads as a new session | owner, this chat (one session per bot) |
| 6 | 2026-12-08 | draft | G2, G5, D2, D3, D5, D6, D7, L4, L5; Q137 decided; B-126, B-127 added | The summary is back, as a background job started early at a prepare share (45%, config), so no turn waits for it. It runs on `claude-haiku-5-5` at low effort, through the model proxy, and reads no tool output or outside turns. If it is not ready at rotation, the epoch starts from the stored-data brief. A `PreCompact` hook rebuilds memory and starts the summary. Dusk bot's 20-second wait is dropped. Q138 is config | Waiting for the summary at rotation: it puts a model call on the turn's path, which D5 of pass 3 ruled out. A second Claude Code session as the summarizer: it brings tools and its own context for one summary, so one model call is used instead. A late summary inserted into a running epoch: it changes the first message after the brief was sent | owner, this chat (add the summary; avoid the wait with compaction) |
