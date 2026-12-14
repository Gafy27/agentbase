# What Claude Code and Codex put in their text and tool events

**Kind:** synthesis
**Source:** read 2026-12-02: [Codex `exec_events.rs`](https://raw.githubusercontent.com/openai/codex/main/codex-rs/exec/src/exec_events.rs) (the Rust definitions of every `codex exec --json` event and item, on `main`); [Codex non-interactive mode](https://developers.openai.com/codex/noninteractive); [Claude Code headless mode](https://code.claude.com/docs/en/headless); [Agent SDK: stream responses](https://code.claude.com/docs/en/agent-sdk/streaming-output); [Agent SDK reference, TypeScript](https://code.claude.com/docs/en/agent-sdk/typescript). Nothing was run.
**Concerns:** P11.1 D1, D2, D5, D6, B-68–B-71
**Verdict axis:** live
**Status:** draft

Tags: [S] stated in the cited source; [I] inference by this note.

**Question:** What fields do Claude Code's stream-json lines and Codex's JSONL items carry for assistant text, tool calls, tool results, subagents and denials, so one neutral display payload can be built from each?

## Answer in plain language

**Claude Code** emits one `assistant` line per content block, so a reply with text and a tool call is two lines, each carrying only its own block. With partial messages on, text also arrives as `stream_event` text deltas first. A tool call is a `tool_use` block (`id`, `name`, `input`). Its result comes back as a `user` line holding a `tool_result` block that names the call by `tool_use_id`; the `user` line may also carry a structured `tool_use_result` that depends on the tool. Messages from a subagent appear in the same stream with a `parent_tool_use_id` set to the id of the Agent call that started it, and the main conversation has null there. Text deltas are for the main session only. The final `result` line carries `result`, `is_error`, `duration_ms`, `total_cost_usd`, `usage` and `permission_denials`, each denial being `{ tool_name, tool_use_id, tool_input }`. [S]

**Codex** emits `item.started`, `item.updated` and `item.completed` events around items, and `turn.started`, `turn.completed`, `turn.failed` and a top-level `error`. Item types are `agent_message` (`text`, the whole message), `reasoning` (`text`), `command_execution` (`command`, `aggregated_output`, `exit_code`, `status`), `file_change` (`changes` of `{ path, kind }`, `status`), `mcp_tool_call` (`server`, `tool`, `arguments`, `result`, `error`, `status`), `collab_tool_call`, `web_search` (`query`, `action`, optional `results`), `todo_list` (`items` of `{ text, completed }`) and `error` (`message`). A `file_change` is emitted only once, when the patch succeeds or fails. An `mcp_tool_call` result holds a list of content blocks and an optional `structured_content`. [S]

## Why it matters for this project

- One Claude Code line holds one block, so the current adapter's "first `tool_use`" rule loses nothing. [I]
- A Codex `file_change` has no start event, so a call line and a result line must come from one item (P11.1 Q65). [I]
- Every built-in tool declares its main argument first (below), so "the first string value of `input`" is a workable one-line summary without a table per tool. This depends on the model sending keys in the declared order, which was not checked (not covered by a blocker; the first string value is still a safe fallback, since a wrong choice only changes the summary). [I]
- Codex gives the agent's text only whole, so its text cannot stream (P11.1 D5). [S]
- Denials are reported by Claude Code in the final line; Codex runs with full access and reports none. [I]

## How it works

Claude Code tool inputs, first field first: [S]

| Tool | Input fields |
|------|--------------|
| Bash | `command`, `timeout?`, `description?`, `run_in_background?` |
| Read | `file_path`, `offset?`, `limit?` |
| Edit | `file_path`, `old_string`, `new_string`, `replace_all?` |
| Write | `file_path`, `content` |
| Glob | `pattern`, `path?` |
| Grep | `pattern`, `path?`, `glob?`, `type?`, `output_mode?` |
| WebFetch | `url`, `prompt`, `offset?` |
| WebSearch | `query`, `allowed_domains?`, `blocked_domains?` |
| Agent | `description`, `prompt`, `subagent_type?` |

The Codex sample in the docs shows `{"type":"item.started","item":{"id":"item_1","type":"command_execution","command":"bash -lc ls","status":"in_progress"}}` and `{"type":"item.completed","item":{"id":"item_3","type":"agent_message","text":"…"}}`. [S]

## Key findings and evidence

| Claim | Source |
|-------|--------|
| An `AssistantMessage` is emitted as each non-empty content block completes; each carries only its own block | Agent SDK streaming page, "Message flow" |
| Stream events (deltas) are for the main session only; subagent messages are complete messages carrying `parent_tool_use_id` | Same page; headless page, "Follow subagent messages" |
| By default a subagent's `tool_use` and `tool_result` blocks are forwarded; its text and thinking blocks need `--forward-subagent-text` | Headless page |
| `SDKUserMessage` has `parent_tool_use_id` and `tool_use_result` (the tool's structured output, shape depends on the tool) | TypeScript reference, `SDKUserMessage` |
| `SDKResultMessage` has `permission_denials: SDKPermissionDenial[]`, each `{ tool_name, tool_use_id, tool_input }` | TypeScript reference |
| Tool input fields in the table above | TypeScript reference, tool input types |
| Codex item types and fields, `file_change` only on completion, `item.updated` for in-progress changes, `error` event | `exec_events.rs` |
| `--json` event types: `thread.started`, `turn.started`, `turn.completed`, `turn.failed`, `item.*`, `error` | Codex non-interactive page |

## Limits and unknowns

- The `tool_result` block's `content` is typed in the Agent SDK pages only as `MessageParam // From Anthropic SDK`; its string-or-blocks shape was not read there (P11.1 B-68). [G]
- The pages describe current releases. The Claude Code and Codex versions in the base image were not checked (P11.1 B-69). [G]
- `exec_events.rs` is read from `main`, which can be ahead of the released `codex` binary. [G]
- The order in which results arrive for parallel calls was not read (P11.1 B-70). [G]
- Whether `command_execution` carries `aggregated_output` on `item.started` was not confirmed beyond the docs sample, which omits it (P11.1 B-71). [G]

## Research recommendation

**Recommendation:** map both harnesses to `{ id, name, input }` calls and `{ id, output, is_error }` results in the adapters, with `parent_id` for Claude Code subagents and `denied` on the turn end (P11.1 D1, D6).
**Considered:** forwarding Claude Code's `tool_use_result` for richer rendering (a diff for Edit, a file list for Glob); rejected for v1 because its shape differs per tool and Codex has nothing like it.
**Why / consequences:** the neutral set is small and the same for both harnesses; per-tool richness waits for a later phase.
**Do not copy:** nothing specific.
