# What `chat` prints today, event by event

**Kind:** module
**Source:** agentbase code in the working tree on `main` (HEAD 4fedbf1 plus uncommitted changes), read 2026-12-02, read-only: `src/cli/chat.ts`, `src/cli/main.ts`, `src/harness/claude-code.ts`, `src/harness/codex.ts`, `src/harness/parser.ts`, `src/worker/turn.ts`, `src/worker/ports.ts`, `src/storage/entities.ts`, `src/storage/schema.sql`. Nothing was run.
**Concerns:** P11.1 Design explained, D1, D2, D7, Q65, Q68
**Verdict axis:** live
**Status:** draft

Tags: [S] stated in the cited source; [I] inference by this note.

**Question:** For each event kind, what does an adapter store and what does `chat` print, for Claude Code and for Codex?

## Answer in plain language

`chat` prints the agent's text only when the payload has a `delta` string (Claude Code) or is the user's own message. A Codex reply is stored as `{ id, type: "agent_message", text }`, which has neither, so it is not printed. Every tool call prints `[tool] ` plus the payload's `name`. A Claude Code call has a `name`; a Codex item has none, so it prints `[tool] undefined`. Every result prints the fixed text `[tool result]`, never its content. The stored events already hold the arguments and the output, because the adapters pass the harness block or item through as the payload; the CLI throws them away. [S]

The two harnesses also differ in what they store. Claude Code's payloads are the Anthropic content blocks (`tool_use` with `id`, `name`, `input`; `tool_result` with `tool_use_id`, `content`). Codex's are the raw items (`command_execution` with `command` and `aggregated_output`, and so on). Nothing makes them the same shape. [S]

## Why it matters for this project

Showing tool output needs no new server data. It needs one agreed shape per event kind so the CLI does not branch on the harness (P11.1 D1). [I]

## How it works

| Event | Claude Code stores | Codex stores | `chat` prints |
|-------|--------------------|--------------|---------------|
| Assistant text | `{ delta }` per text delta; whole text blocks are dropped | `{ id, type: "agent_message", text }` when complete | the delta; nothing for Codex |
| Tool call | the `tool_use` block of an `assistant` line | the item from `item.started` for `command_execution`, `file_change`, `mcp_tool_call`, `web_search` | `[tool] <name>`; Codex has no `name` |
| Tool result | the `tool_result` block of a `user` line | the item from `item.completed` of the same four types | `[tool result]` |
| Turn end | `{ result, permission_denials }` | `{ usage }` | a blank line |
| Turn failed | `{ reason }` | `{ reason }` | `! turn failed: <reason>` |

Further facts from the code: [S]

- The Codex adapter's line schema lists `thread.started`, `item.started`, `item.completed`, `turn.completed` and `turn.failed`. A `turn.started`, an `item.updated` or a top-level `error` line fails the schema, and `parser` returns null for it, so it is dropped without a trace.
- An `item.completed` of any tool item becomes a `tool_result`, even when no `item.started` came first. Codex emits a `file_change` item only when it completes (see the shapes note), so a patch gives a result with no call.
- The Claude Code adapter keeps the first `tool_use` of an `assistant` line and the first `tool_result` of a `user` line.
- The worker stores one event per log line, with the raw line in `raw`. `events.payload` is `jsonb` with no size limit in the schema or the store, and `raw` is stored in the same row, so a large tool output is stored twice. [S]
- `render` returns a boolean for "session ended" and prints the prompt on `session_status` idle; both stay as they are.

## Key findings and evidence

| Claim | Source |
|-------|--------|
| `message` prints only `p.delta` or a user-authored `p.text` | `src/cli/chat.ts`, `render` |
| `tool_call` prints `[tool] ${p.name}`; `tool_result` prints `[tool result]` | `src/cli/chat.ts`, `render` |
| Codex `agent_message` is stored whole as a `message` payload | `src/harness/codex.ts`, `toLine` |
| Codex lines of other types are dropped | `src/harness/codex.ts` `Line`; `src/harness/parser.ts` |
| One event per line, no payload cap | `src/worker/turn.ts`; `src/storage/schema.sql` line 71 |

## Limits and unknowns

A source read only. The `[tool] undefined` and missing Codex text are what the code does on the payload shapes the Codex source defines (see the shapes note); no Codex run confirmed them. The tests in `src/cli/cli.test.ts` and `src/harness/harness.test.ts` were not read for what they pin down. [G]

## Research recommendation

**Recommendation:** adopt neutral display payloads written by the adapters (P11.1 D1); replace only `render`.
**Considered:** keep raw payloads and branch in the CLI; rejected because each new harness would add a branch.
**Why / consequences:** the CLI stays small and harness-free; old stored events no longer render fully (P11.1 D7, Q67).
**Do not copy:** nothing specific.
