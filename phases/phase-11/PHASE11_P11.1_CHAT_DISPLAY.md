# P11.1 Chat display: a Claude Code style terminal chat for any harness

Status: implemented (pass 2, 2026-12-02), not yet run against the real harnesses. Gates Q65–Q69 answered by the implementer, owner to confirm. Blockers B-68–B-71 open.
Extends: [P4.1](../phase-4/PHASE4_P4.1_CLI.md) D2 and D3 (what `chat` prints), [P3.2](../phase-3/PHASE3_P3.2_HARNESS_ADAPTERS.md) (what an adapter turns an output line into), [P1.3](../phase-1/PHASE1_P1.3_SESSION_API.md) D6 (the event kinds). It edits none of them.
Depends on: [P1.3](../phase-1/PHASE1_P1.3_SESSION_API.md) for the event stream, [P2.1](../phase-2/PHASE2_P2.1_TURN_WORKER.md) for how a log line becomes an event.
Research: [what the chat prints today](indexing/WHAT_CHAT_PRINTS_TODAY.md), [what Claude Code and Codex emit](indexing/HARNESS_EVENT_SHAPES.md).

## Design explained

Today `chat` prints the agent's text and one bare line per tool: `[tool] Bash`, then `[tool result]` with nothing in it. A person cannot see what the agent ran, what came back, or why it stopped. With Codex it is worse: the agent's replies are not printed at all, and every tool shows as `[tool] undefined` ([research](indexing/WHAT_CHAT_PRINTS_TODAY.md)). The owner wants the chat to read like Claude Code's own terminal: the agent's text, each tool call with its arguments, and each tool's output under it, for whichever harness the agent runs (request of 2026-12-02). [pass 1]

The design has two halves. First, the harness adapters turn each harness's own tool and message shapes into one neutral payload per event kind, so Claude Code and Codex look the same downstream ([D1](#d1--adapters-write-one-neutral-payload-per-event-kind)). Second, the CLI renders only that neutral payload, in the Claude Code layout: a bullet for the agent's text, a bullet with the tool name and a one-line summary for each call, and the result indented under it with a hook marker, cut to a few lines ([D2](#d2--the-claude-code-layout), [D3](#d3--results-are-cut-to-a-few-lines-and---full-shows-all)). The CLI never learns which harness it is talking to, so a third harness needs one adapter and no CLI change. [pass 1]

For example, a Claude Code turn prints:

```
> fix the failing test
● I'll run the tests first.
● Bash(npm test)
  ⎿  FAIL src/sum.test.ts
     expected 3, received 2
     … +14 lines
● Read(src/sum.ts)
  ⎿  export const sum = (a, b) => a - b;
● Edit(src/sum.ts)
  ⎿  done
● The bug was a minus sign in sum. The test passes now.
```

A Codex turn prints the same shape, with its tool names. [pass 1]

## Context and scope

Claude Code's terminal shows text with a bullet, each tool call as the tool name with its main argument, and the result under it, shortened. The owner asked for that experience for "any provider agent" (request of 2026-12-02). In scope: how adapters normalize events, how the CLI prints them, color, truncation, subagent nesting, and permission denials. Out of scope: anything that needs a new route or a new event kind, and anything interactive during a turn ([Non-goals](#goals-and-non-goals)). [pass 1]

## Goals and non-goals

**Goals**

- **G1 —** Every tool call prints with its name and a one-line summary of its arguments, for Claude Code and for Codex. [pass 1]
- **G2 —** Every tool result prints under its call, cut to a few lines, with a way to see all of it. [pass 1]
- **G3 —** The agent's text prints for both harnesses, as it arrives where the harness streams it. [pass 1]
- **G4 —** The CLI holds no harness-specific code. [pass 1]

**Non-goals**

- Markdown rendering, syntax highlighting, and file diffs. The text prints as written.
- A spinner, a status line, token or cost totals, and the model's thinking or reasoning text.
- Keys that expand a result in place (Claude Code's Ctrl-O), slash commands, multi-line input, input history.
- Approving or denying a tool call during a turn. Nobody approves calls in v1 (P3.2 D3).
- A web or editor client. Any later client reads the same neutral payloads.

## Responsibilities and dependencies

| Part | Owns and hides | Caller-visible behavior | Depends on, and why |
|------|----------------|-------------------------|---------------------|
| Display payload schemas (one zod module) | The neutral shape of a message, a tool call and a tool result | Adapters build them and the CLI parses them, from one definition | `src/storage/entities.ts` event kinds |
| Claude Code adapter | stream-json blocks to neutral payloads | Events carry `name`, `input`, `output`, `is_error` and the nesting id | The headless output format |
| Codex adapter | JSONL items to neutral payloads | The same, from items | `codex exec --json` |
| CLI renderer (`chat.ts`) | Layout, truncation, color, line state | A readable stream; no harness names | The neutral payloads only |

## Decisions and rationale

### D1 — Adapters write one neutral payload per event kind

The neutral payloads, defined once as zod schemas and used by both sides:

| Kind | Payload |
|------|---------|
| `message` (assistant) | `{ delta }` for streamed text, or `{ text }` for a whole message. The user's own message stays `{ author: "user", text }` |
| `tool_call` | `{ id, name, input, parent_id? }` — `input` is an object, `parent_id` the id of the call that started a subagent |
| `tool_result` | `{ id, output, is_error }` — `output` is plain text |
| `turn_completed` | adds `denied`: a list of `{ name, input }` the harness refused (Claude Code reports them; Codex does not) |

`id` pairs a result with its call. The raw harness line still rides along in `raw`, so nothing is lost. The CLI parses these with zod, the same way it parses every reply (P4.1 D1). The alternative, having the CLI read each harness's raw block, puts a Claude Code branch and a Codex branch in the CLI and a new branch for every harness added, which breaks G4. Adapters already own the job of turning an output line into an event kind (P3.2), so this is that job done fully. [pass 1]

**Claude Code mapping.** `tool_use` block: `id`, `name`, `input` as they are. `tool_result` block: `id` is `tool_use_id`; `output` is the content when it is a string, or its text blocks joined when it is a list; `is_error` as sent. A line whose `parent_tool_use_id` is not null sets `parent_id`. The adapter already keeps only the first `tool_use` per `assistant` line, which loses nothing because Claude Code emits one content block per line ([evidence](indexing/HARNESS_EVENT_SHAPES.md)). [pass 1]

**Codex mapping.** The item `id` is the call `id`.

| Item | Call `name` and `input` | Result `output` and `is_error` |
|------|-------------------------|--------------------------------|
| `command_execution` | `shell`, `{ command }` | `aggregated_output`; error when status is `failed` or `declined`, or the exit code is not 0 |
| `file_change` | `patch`, `{ changes }` | one line per change (`update path`); error when status is `failed` |
| `mcp_tool_call` | `mcp__<server>__<tool>`, the item's `arguments` | the result's text blocks, or `error.message`; error when status is `failed` |
| `web_search` | `web_search`, `{ query }` | the result titles, or empty |
| `agent_message` | a `message` event `{ text }` | |

MCP tools are named `mcp__<server>__<tool>` on both harnesses, so one MCP server looks the same under either. `reasoning`, `todo_list`, `collab_tool_call` and the item and top-level `error` events are not shown in v1. `file_change` is emitted only once, when it completes, so its call and result come from one line: `parse` returns a list of events instead of one (Q65). [pass 1]

### D2 — The Claude Code layout

The renderer prints these, in the order of the events:

| Event | Output |
|-------|--------|
| The user's own line (from another client or a reconnect) | `> text` |
| Assistant text | `● ` before the first text of a block, then the text as it arrives |
| Tool call | `● Name(summary)` on its own line; a subagent's calls are indented two spaces more than their parent's |
| Tool result | `  ⎿  ` and the output, with continuation lines aligned under it; error results in red |
| `turn_completed` with `denied` | `  ⎿  denied: Name(summary)` per denial, so a refused call is not silent |
| `turn_failed` | `! turn failed: reason` in red |
| `session_status` idle | the `> ` prompt, as today |

The summary is the first string value in `input`, on one line, cut to the terminal width. That is the main argument for every Claude Code built-in tool, because each declares it first: `command` for Bash, `file_path` for Read, Edit and Write, `pattern` for Glob and Grep, `url` for WebFetch, `query` for WebSearch, `description` for Agent ([evidence](indexing/HARNESS_EVENT_SHAPES.md)). When `input` has no string value, the summary is its JSON, cut. No per-tool table is kept. The renderer remembers whether the cursor is mid-line, so a tool bullet or a result always starts on a new line, and text after a result starts on a new line too. When results arrive out of order (parallel calls), a result whose call is not the last one printed is prefixed with its call's name. [pass 1]

### D3 — Results are cut to a few lines, and `--full` shows all

A result longer than the limit prints its first lines and then `… +N lines`. `chat <target> --full` prints every line. The limit is one named constant; the proposed value is 5 (Q66). The cut is display only: the stored event keeps the whole output (L1). In-place expansion needs a key handler on a line-based prompt, which is a non-goal. [pass 1]

### D4 — Color only on a terminal

ANSI color is used when stdout is a terminal and `NO_COLOR` is not set; otherwise the output is the same text with no escape codes, so a pipe or a log file stays readable. Color marks four things: the bullet, dim result lines, red errors, and the prompt. No other styling. [pass 1]

### D5 — Text streams where the harness streams it; Codex text arrives whole

Claude Code sends text deltas, so text appears as it is generated. Codex sends an `agent_message` only when the message is complete, so its text appears in one piece. That is a difference in the harness, not in the CLI, and it is not hidden or faked. [pass 1]

### D6 — Subagents nest one level

Claude Code forwards a subagent's tool calls and results with the id of the call that started it. The adapter writes that as `parent_id`, and the renderer indents those calls under the parent call. Deeper nesting prints at the same depth as the first level, to keep lines short. Subagent text is not forwarded by default and is not requested here. [pass 1]

### D7 — A payload that does not parse prints its kind, dimmed, and the chat continues

Events stored before this phase carry the old raw shapes and fail the neutral schema. They print as the dim event kind (`tool_call`), so a replay of an old session does not crash and shows that something happened. Nothing else is done for them (Q67). [pass 1]

### D8 — Implementation shape

One module of display schemas next to the event schemas (`src/storage/entities.ts` already holds `EventKind`). Both adapters build their payloads with those schemas, so a mapping that drifts fails a test. `chat.ts` keeps `follow`, `say` and the session handling; only `render` is replaced, by a small renderer in its own file that takes an event and returns text, so it is tested without a terminal. `main.ts` passes the `--full` flag. No new route, no schema change, no new dependency. [pass 1]

## Limits

- **L1 —** The cut and the summary are display only. The stored event, its `output` and its `raw` line are not shortened by the CLI. Adapters do not shorten `output` either; whether they should is Q68. Secret scrubbing (P3.3 D6) applies to the event before it is stored, so the CLI never sees an unscrubbed value. [pass 1]
- **L2 —** The CLI prints neutral fields only. It does not print `raw`. [pass 1]

## Unresolved questions and blockers

| Id | Assumption or unknown | Source or evidence gap | Affected decision / blocked work | Resolution needed |
|----|-----------------------|------------------------|----------------------------------|-------------------|
| Q65 | `parse` may return a list of events, so one `file_change` line gives a call and a result (proposed) | `HarnessAdapter.parse` returns one line today (`src/worker/ports.ts`); the worker batches one event per log line | D1 Codex `file_change` | Owner gate: A list (small change to the port and the worker loop); B a `file_change` prints as a result only, with its changes as the text, no call line |
| Q66 | A result shows 5 lines before `… +N lines` (proposed) | A taste value; Claude Code's own cut is not documented in what was read | D3 | Owner gate: the number, and whether `--full` is the right way to see more |
| Q67 | Old events print as a dim kind and are not converted (proposed) | The service is not deployed, so old events are development data | D7 | Owner gate: A as proposed; B a one-time conversion of stored payloads |
| Q68 | Adapters keep the whole `output`; the event is stored with it and with the raw line, so a large output is stored twice (proposed, since nothing caps it today) | No size cap on `events.payload` or `raw` was found in `schema.sql` or `store.ts`; a `cat` of a large file makes a large row | L1, P2.1 | Owner gate: A no cap; B the adapter cuts `output` at a byte limit and marks it, `raw` keeps all |
| Q69 | Codex tool names (`shell`, `patch`, `web_search`) are ours; Codex's own client uses other labels | Not in the sources read | D1 Codex table | Owner gate: pick names |
| B-68 | The exact shape of a Claude Code `tool_result` block's `content` (a string or a list of blocks, and which block kinds) was not read; it comes from the Anthropic SDK `MessageParam` type | The Agent SDK page says `message: MessageParam // From Anthropic SDK` and does not expand it | D1 Claude Code mapping | A real stream from the pinned Claude Code version, or the SDK type |
| B-69 | The Claude Code and Codex versions in the base image were not checked against the docs read, which describe current versions | Phase 6 pins the image; no run was made | D1 | Run one turn of each harness from the image and diff its lines against the schemas |
| B-70 | Whether parallel Claude Code tool calls give results in call order was not read; the out-of-order prefix rule in D2 assumes they may not | No source read | D2 | A real parallel-tool turn |
| B-71 | Codex `command_execution` carries `aggregated_output` only on completion; the sample in the docs shows the started item without it | `codex exec --json` page sample; Rust source | D1 | Confirm with a real run |

## Changelog

| Pass | Date | Status | Ids | Change | Rejected | Picked by |
|------|------|--------|-----|--------|----------|-----------|
| 2 | 2026-12-02 | implemented | G1–G4, D1–D8, L1–L2; Q65 B, Q66 5 lines, Q67 A, Q68 A, Q69 as proposed; B-68–B-71 open | Built to pass 1 with the gate choices above, which the implementer picked for the owner's request to keep it minimal (owner to confirm). Codex items are one zod union, so an unknown item drops out at parse time, with no list of types. Claude denials read `tool_name` and `tool_input`; that shape is not verified (B-68). Color and `--full` added. The prompt is colored too. No real harness run | Q65 A (`parse` returns a list): a port and worker change for one item type. A zod-per-harness renderer, rejected: the CLI stays harness-free (G4) | owner request 2026-12-02 ("implement P11.1 with zod and enums, no hardcoded values, delete code and dead logic") |
| 1 | 2026-12-02 | draft | G1–G4, D1–D8, L1–L2, Q65–Q69, B-68–B-71 | First pass. Neutral display payloads written by the adapters, a Claude Code layout in the CLI, truncation with `--full`, color on a terminal only, subagent nesting, permission denials shown. No code written | The CLI reading each harness's raw blocks (breaks G4). A per-tool summary table (a list to keep in step with every harness). Expanding a result in place with a key (needs a raw-mode input layer). Markdown and diff rendering (not asked; large) | owner, request of 2026-12-02 ("make the chat cli like claude code, see tool outputs and the agent's text, for any provider agent"); D1–D8 proposed by designer, not reviewed |
