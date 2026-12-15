import assert from "node:assert/strict";
import { test } from "node:test";
import { createNormalizer } from "./stream.ts";

const line = (value: unknown) => JSON.stringify(value);
const normalizeAll = (lines: string[]) => {
  const normalize = createNormalizer();
  return lines.flatMap((text) => normalize(text));
};

/** The lines a headless run prints when it has no login: init, a status, the failed assistant call, then the failed result. */
const NOT_LOGGED_IN = [
  line({ type: "system", subtype: "init", session_id: "0b6f", tools: [], model: "claude-sonnet-5-5" }),
  line({ type: "system", subtype: "status", status: "requesting" }),
  line({ type: "assistant", error: "no_credential", message: { content: [{ type: "text", text: "Not logged in · Please run /login" }] } }),
  line({ type: "result", subtype: "success", is_error: true, result: "Not logged in · Please run /login" }),
];

test("a run with no login: init, status, and one error even though the assistant and result lines both carry it", () => {
  assert.deepEqual(normalizeAll(NOT_LOGGED_IN), [
    { kind: "status", status: "started" },
    { kind: "status", status: "requesting" },
    { kind: "error", code: "no_credential", message: "Not logged in · Please run /login" },
  ]);
});

test("assistant text and thinking become text and thinking events", () => {
  assert.deepEqual(normalizeAll([line({ type: "assistant", message: { content: [{ type: "thinking", thinking: "hm" }, { type: "text", text: "Hi" }] } })]), [
    { kind: "thinking", text: "hm" },
    { kind: "text", text: "Hi" },
  ]);
});

test("a tool call is named by its ACP kind, and an edit carries its diff", () => {
  const events = normalizeAll([
    line({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: "a.md" } }] } }),
    line({ type: "assistant", message: { content: [{ type: "tool_use", id: "t2", name: "Edit", input: { file_path: "a.md", old_string: "x", new_string: "y" } }] } }),
    line({ type: "assistant", message: { content: [{ type: "tool_use", id: "t3", name: "Bash", input: { command: "ls" } }] } }),
    line({ type: "assistant", message: { content: [{ type: "tool_use", id: "t4", name: "mcp__linear__list", input: {} }] } }),
  ]);
  assert.deepEqual(events.map((e) => (e.kind === "tool_start" ? [e.name, e.tool_kind, e.diff ?? null] : e.kind)), [
    ["Read", "read", null],
    ["Edit", "edit", { path: "a.md", oldText: "x", newText: "y" }],
    ["Bash", "execute", null],
    ["mcp__linear__list", "other", null],
  ]);
});

test("a write's diff has no old text; a tool result is plain text, and a failed one says so", () => {
  const events = normalizeAll([
    line({ type: "assistant", message: { content: [{ type: "tool_use", id: "w", name: "Write", input: { file_path: "new.md", content: "hello" } }] } }),
    line({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "w", content: [{ type: "text", text: "done" }] }] } }),
    line({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "b", content: "boom", is_error: true }] } }),
  ]);
  assert.deepEqual(events, [
    { kind: "tool_start", tool_id: "w", name: "Write", tool_kind: "edit", input: { file_path: "new.md", content: "hello" }, diff: { path: "new.md", oldText: "", newText: "hello" } },
    { kind: "tool_end", tool_id: "w", status: "completed", output: "done" },
    { kind: "tool_end", tool_id: "b", status: "failed", output: "boom" },
  ]);
});

test("the todo tool is a plan, not a tool call", () => {
  const events = normalizeAll([line({ type: "assistant", message: { content: [{ type: "tool_use", id: "p", name: "TodoWrite", input: { todos: [{ content: "one", status: "pending" }] } }] } })]);
  assert.deepEqual(events, [{ kind: "plan", entries: [{ content: "one", status: "pending" }] }]);
});

test("a successful result ends the turn; a stop reason or the turn limit sets the reason", () => {
  assert.deepEqual(normalizeAll([line({ type: "result", subtype: "success", is_error: false, stop_reason: "end_turn" })]), [{ kind: "turn_end", reason: "end_turn" }]);
  assert.deepEqual(normalizeAll([line({ type: "result", subtype: "success", is_error: false, stop_reason: "max_tokens" })]), [{ kind: "turn_end", reason: "max_tokens" }]);
  assert.deepEqual(normalizeAll([line({ type: "result", subtype: "success", is_error: false, stop_reason: "refusal" })]), [{ kind: "turn_end", reason: "refusal" }]);
  assert.deepEqual(normalizeAll([line({ type: "result", subtype: "error_max_turns", is_error: false, stop_reason: null })]), [{ kind: "turn_end", reason: "max_turn_requests" }]);
});

test("a result that is an error is one error event, carrying the code and text Claude gave", () => {
  const events = normalizeAll([
    line({ type: "result", subtype: "success", is_error: true, api_error: "rate_limited", result: "slow down" }),
  ]);
  assert.deepEqual(events, [{ kind: "error", code: "rate_limited", message: "slow down" }]);
});

test("lines and blocks this file does not read are passed over; text that is not JSON is too", () => {
  assert.deepEqual(normalizeAll([
    "not json at all",
    line({ type: "stream_event", event: {} }),
    line({ type: "assistant", message: { content: [{ type: "server_tool_use", id: "x" }, { type: "text", text: "kept" }] } }),
  ]), [{ kind: "text", text: "kept" }]);
});
