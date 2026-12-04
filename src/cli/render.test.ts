import { test } from "node:test";
import assert from "node:assert/strict";
import type { Event } from "../storage/entities.ts";
import { renderer } from "./render.ts";

const event = (kind: Event["kind"], payload: Record<string, unknown>): Event =>
  ({ session_id: "s", seq: 1, message_id: null, kind, payload, raw: null, created_at: "" });

/** The text the renderer writes for these events, in order. `sent` is the user's own lines awaiting their echo. */
function show(events: Event[], options: { full?: boolean; color?: boolean; width?: number; sent?: string[] } = {}) {
  const render = renderer({ full: false, expand: "ctrl+o", color: false, width: 80, sent: [], ...options });
  return events.map(render).join("");
}

const result = (lines: number) => Array.from({ length: lines }, (_, i) => `${i + 1}`);
const block = (rows: string[]) => rows.map((row, i) => `${i === 0 ? "  ⎿  " : "     "}${row}\n`).join("");

test("text streams under one bullet, and a call starts on its own line with its result under it (D2)", () => {
  const out = show([
    event("message", { delta: "I'll " }),
    event("message", { delta: "run it." }),
    event("tool_call", { id: "t1", name: "Bash", input: { command: "npm test" } }),
    event("tool_result", { id: "t1", output: "ok", is_error: false }),
    event("turn_completed", {}),
    event("message", { text: "Done." }),
  ]);
  assert.equal(out, "● I'll run it.\n● Bash(npm test)\n  ⎿  1 line (ctrl+o to expand)\n● Done.\n");
});

test("a result is one line saying how to expand it; full shows every line (D3)", () => {
  const lines = result(8);
  const tool = [event("tool_call", { id: "t1", name: "Bash", input: { command: "ls" } }), event("tool_result", { id: "t1", output: lines.join("\n"), is_error: false })];
  assert.equal(show(tool), "● Bash(ls)\n  ⎿  8 lines (ctrl+o to expand)\n");
  assert.equal(show(tool, { full: true }), `● Bash(ls)\n${block(lines)}`);
});

test("a collapsed error shows its first line; an empty result says so", () => {
  const out = show([
    event("tool_result", { id: "t1", output: "boom\nat x", is_error: true }),
    event("tool_result", { id: "t2", output: "", is_error: false }),
  ]);
  assert.equal(out, "  ⎿  boom (ctrl+o to expand)\n  ⎿  (no output)\n");
});

test("color follows the option: errors are red, results dim, the bullet green (D4)", () => {
  const out = show([
    event("tool_call", { id: "t1", name: "Bash", input: { command: "x" } }),
    event("tool_result", { id: "t1", output: "boom", is_error: true }),
  ], { color: true });
  assert.equal(out, "\x1b[32m●\x1b[39m Bash(x)\n  ⎿  \x1b[31mboom\x1b[39m\n");
});

test("a result whose call is not the last one printed names the call (D2)", () => {
  const out = show([
    event("tool_call", { id: "a", name: "Read", input: { file_path: "a.ts" } }),
    event("tool_call", { id: "b", name: "Grep", input: { pattern: "x" } }),
    event("tool_result", { id: "b", output: "none", is_error: false }),
    event("tool_result", { id: "a", output: "export {}", is_error: false }),
  ], { full: true });
  assert.equal(out, "● Read(a.ts)\n● Grep(x)\n  ⎿  none\n  ⎿  Read: export {}\n");
});

test("a subagent's call is indented under its parent, and a long summary is cut to the width (D2, D6)", () => {
  const out = show([event("tool_call", { id: "t2", name: "Grep", input: { pattern: "x".repeat(100) }, parent_id: "t1" })], { width: 30 });
  assert.equal(out, `  ● Grep(${"x".repeat(30 - "Grep".length - 4 - 1)}…)\n`);
});

test("a call with no string argument shows its input as JSON (D2)", () => {
  assert.equal(show([event("tool_call", { id: "t1", name: "Plan", input: { steps: 2 } })]), "● Plan({\"steps\":2})\n");
});

test("denied calls and a failed turn are printed, not silent (D2)", () => {
  assert.equal(
    show([event("turn_completed", { denied: [{ name: "Bash", input: { command: "rm -rf x" } }] }), event("turn_failed", { reason: "boom" })]),
    "  ⎿  denied: Bash(rm -rf x)\n! turn failed: boom\n",
  );
});

test("a payload that does not parse prints its kind, dimmed, and the chat goes on (D7)", () => {
  assert.equal(show([event("tool_call", { name: "old" }), event("message", { delta: "hi" })], { color: true }), "\x1b[2mtool_call\x1b[22m\n\x1b[32m●\x1b[39m hi");
});

test("the user's own line is not printed again when the server echoes it; another client's line is (D2)", () => {
  const sent = ["mine"];
  assert.equal(show([event("message", { author: "user", text: "mine" }), event("message", { author: "user", text: "theirs" })], { sent }), "> theirs\n");
  assert.deepEqual(sent, []);
});

test("events the chat does not show print nothing", () => {
  assert.equal(show([event("turn_started", {}), event("session_status", { status: "idle" })]), "");
});
