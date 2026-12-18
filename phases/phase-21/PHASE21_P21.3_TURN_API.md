# P21.3 — Server turn API and event normalization

**Goal:** the server runs one detached headless Claude turn per prompt and exposes its work as stored, resumable events.

## Steps

1. **Headless command.** `claude -p --output-format stream-json --resume <id>` (`--session-id` on the first turn), built by the launch planner. The prompt is passed by file, not on the command line. Field names come from the P21.1 capture, not from memory.
2. **Routes.** `POST /agent-sessions`; `POST /agent-sessions/:id/turns` (`409` if a turn is already running); `GET /agent-sessions/:id/events?after=`; `POST /agent-sessions/:id/cancel`; `POST /agent-sessions/:id/end`. `/machines` gains `state` and `kind`. The README session table is replaced with these routes.
3. **Runner interface.** `ensure`, `start`, `poll`, `kill`, `run`. The sandbox runner wraps the existing adapter. Poll backs off to a cap while idle and returns output bytes and liveness.
4. **Event store.** Events are written to SQLite before they are streamed; streams resume by event id. Kinds: `status`, `text`, `thinking`, `tool_start`, `tool_end`, `plan`, `approval_request`, `turn_end`, `error`.
5. **Normalization.** `stream-json` line → event → ACP update. Tool kinds map to `read`, `edit`, `execute`, `search`, `fetch`; edits carry a diff; command output is plain content, not a terminal.
6. **Cancel.** Kill the process group, deny pending approvals, store `turn_end` as `cancelled`.

## Done when

- A turn on a real sandbox streams text and a tool call and ends; a second turn resumes the same Claude session.
- A dropped connection resumes from the last event id with no gap and no repeat.
- A provider timeout during a turn does not stop the turn; polling resumes from the stored offset.
