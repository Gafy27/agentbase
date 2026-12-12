import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeCode } from "./claude-code.ts";
import { codex } from "./codex.ts";
import { HarnessSpec } from "./spec.ts";

// The spec a harness runs with (P3.2): one instruction, one MCP server, and allow and deny rules. Written here, so no file is read.
const spec = HarnessSpec.parse({
  run: { harness: "claude-code", model: { id: "claude-sonnet-5-5" } },
  instructions: [{ content: { text: "You triage support tickets. For each ticket, read the linked issue,\nlabel it by area and priority, and write one sentence explaining why.\nNever close a ticket." } }],
  mcp_servers: [{ name: "linear", url: "https://mcp.linear.app/mcp", headers: { Authorization: "Bearer ${LINEAR_TOKEN}" } }],
  permissions: {
    allow: [{ tool: "read", match: null }, { tool: "grep", match: null }],
    deny: [{ tool: "bash", match: "rm -rf *" }, { tool: "bash", match: "git push --force*" }],
  },
});
const asCodex = { ...spec, run: { ...spec.run, harness: "codex" as const }, permissions: { allow: [], deny: [] } };
const evil = `it's "quoted" $(touch pwned) \`id\` $HOME`;

/** Runs a command string through sh with `claude` and `codex` replaced by a stub that prints its arguments, one per line. */
function run(command: string, env: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "harness-"));
  for (const bin of ["claude", "codex"]) {
    writeFileSync(join(dir, bin), `#!/bin/sh\nprintf 'CONFIG=%s\\n' "$CLAUDE_CONFIG_DIR$CODEX_HOME"\nfor a in "$@"; do printf 'ARG=%s\\n' "$a"; done\n`);
    chmodSync(join(dir, bin), 0o755);
  }
  const out = execFileSync("sh", ["-c", command], { cwd: dir, env: { PATH: `${dir}:${process.env.PATH}`, HOME: dir, ...env }, encoding: "utf8" });
  const lines = out.split("\n");
  return { dir, args: lines.filter((l) => l.startsWith("ARG=")).map((l) => l.slice(4)), config: lines[0]!.slice(7) };
}
const after = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

test("claude code: one print-mode run carries the whole spec and nothing is written to disk (D2, L1)", () => {
  const { args, config, dir } = run(claudeCode.command(spec, { mode: "turn", prompt: evil, resumeId: null }));
  assert.equal(config, join(dir, ".agentbase/claude-code"));
  assert.equal(args.at(-1), evil, "the prompt arrives as one argument, unexpanded");
  assert.equal(args.at(-2), "--");
  assert.ok(!args.includes("--resume"));
  assert.equal(after(args, "--model"), "claude-sonnet-5-5");
  assert.match(after(args, "--append-system-prompt")!, /You triage support tickets/);
  assert.deepEqual(JSON.parse(after(args, "--mcp-config")!), { mcpServers: { linear: { type: "http", url: "https://mcp.linear.app/mcp", headers: { Authorization: "Bearer ${LINEAR_TOKEN}" } } } });
  assert.deepEqual(JSON.parse(after(args, "--settings")!).permissions, { allow: ["Read", "Grep"], deny: ["Bash(rm -rf *)", "Bash(git push --force*)"] });
  assert.throws(() => readFileSync(join(dir, "pwned")), "the prompt was not executed");
});

test("claude code resumes by the stored session id (D1)", () => {
  assert.equal(after(run(claudeCode.command(spec, { mode: "turn", prompt: "again", resumeId: "s-1" })).args, "--resume"), "s-1");
});

test("claude code interactive: no print mode and no prompt; the same connectors and permissions as a turn; a new or resumed session id (P18.1 D4, L3)", () => {
  const turn = run(claudeCode.command(spec, { mode: "turn", prompt: "hi", resumeId: null })).args;
  const fresh = run(claudeCode.command(spec, { mode: "interactive", harnessSession: { id: "s-2", resume: false } })).args;
  const resumed = run(claudeCode.command(spec, { mode: "interactive", harnessSession: { id: "s-2", resume: true } })).args;
  assert.ok(!fresh.includes("-p") && !fresh.includes("--") && !fresh.includes("--output-format"), "no print mode, stream flags or prompt");
  assert.equal(after(fresh, "--session-id"), "s-2");
  assert.ok(!fresh.includes("--resume"));
  assert.equal(after(resumed, "--resume"), "s-2");
  assert.ok(!resumed.includes("--session-id"));
  for (const flag of ["--model", "--permission-mode", "--append-system-prompt", "--mcp-config", "--settings"]) {
    assert.equal(after(fresh, flag), after(turn, flag), flag);
  }
});

test("codex: instructions file in a private home, MCP servers as overrides, headers filled from the environment (D4)", () => {
  const withServer = { ...asCodex, instructions: [{ content: { text: evil } }], mcp_servers: spec.mcp_servers };
  const { args, config, dir } = run(codex.command(withServer, { mode: "turn", prompt: "go", resumeId: null }), { LINEAR_TOKEN: "tok-en" });
  assert.equal(config, join(dir, ".agentbase/codex"));
  assert.equal(readFileSync(join(config, "AGENTS.md"), "utf8"), evil);
  assert.deepEqual(args.slice(0, 2), ["exec", "--json"]);
  assert.equal(after(args, "-c"), 'mcp_servers.linear={url="https://mcp.linear.app/mcp",http_headers={"Authorization"="Bearer tok-en"}}');
  assert.equal(args.at(-1), "go");
  assert.throws(() => readFileSync(join(dir, "pwned")));
});

test("codex resumes with the exec resume subcommand (D1)", () => {
  const { args } = run(codex.command(asCodex, { mode: "turn", prompt: "again", resumeId: "t-1" }));
  assert.deepEqual([args[0], args[1]], ["exec", "resume"]);
  assert.deepEqual(args.slice(-3), ["--", "t-1", "again"]);
  assert.throws(() => codex.command(asCodex, { mode: "interactive", harnessSession: { id: "t-2", resume: false } }), /B-122/);
});

const lines = (adapter: typeof claudeCode, input: object[]) => input.map((l) => adapter.parse(JSON.stringify(l)));

test("claude code output becomes P1.3 events; noise and repeated text give none (D6)", () => {
  const text = { type: "text", text: "hi" };
  const use = { type: "tool_use", id: "t1", name: "Read", input: {} };
  const got = lines(claudeCode, [
    { type: "system", subtype: "init", session_id: "s-1" },
    { type: "system", subtype: "hook_started" },
    { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "h" } } },
    { type: "stream_event", event: { type: "message_start" } },
    { type: "assistant", message: { content: [text] } },
    { type: "assistant", message: { content: [use] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] } },
    { type: "result", subtype: "success", is_error: false, result: "done", permission_denials: [{ tool_name: "Bash", tool_input: { command: "rm" } }] },
    { type: "result", subtype: "success", is_error: true, result: "Invalid API key" },
  ]);
  assert.deepEqual(got.map((l) => l?.kind ?? null), ["turn_started", null, "message", null, null, "tool_call", "tool_result", "turn_completed", "turn_failed"]);
  assert.equal(got[0]!.harness_session_id, "s-1");
  assert.deepEqual(got[2]!.payload, { delta: "h" });
  assert.deepEqual(got[5]!.payload, { id: "t1", name: "Read", input: {}, parent_id: undefined });
  assert.deepEqual(got[6]!.payload, { id: "t1", output: "ok", is_error: false });
  assert.deepEqual(got[7]!.payload, { denied: [{ name: "Bash", input: { command: "rm" } }] });
  assert.deepEqual(got[8]!.payload, { reason: "Invalid API key" });
  assert.equal(claudeCode.parse("Warning: something on stderr"), null);
});

test("claude code: a subagent's call carries its parent, a result's content list becomes text, and a denial with no input still counts (P11.1 D1, D6)", () => {
  const sub = claudeCode.parse(JSON.stringify({ type: "assistant", parent_tool_use_id: "t0", message: { content: [{ type: "tool_use", id: "t2", name: "Grep", input: { pattern: "x" } }] } }));
  assert.deepEqual(sub?.payload, { id: "t2", name: "Grep", input: { pattern: "x" }, parent_id: "t0" });
  const list = claudeCode.parse(JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t2", is_error: true, content: [{ type: "text", text: "a" }, { type: "image" }, { type: "text", text: "b" }] }] } }));
  assert.deepEqual(list?.payload, { id: "t2", output: "a\n\nb", is_error: true });
  const denied = claudeCode.parse(JSON.stringify({ type: "result", subtype: "success", is_error: false, permission_denials: [{ tool_name: "Write" }] }));
  assert.deepEqual(denied?.payload, { denied: [{ name: "Write", input: {} }] });
});

test("codex output becomes P1.3 events (D6)", () => {
  const got = lines(codex, [
    { type: "thread.started", thread_id: "t-1" },
    { type: "turn.started" },
    { type: "item.started", item: { id: "i1", type: "command_execution", command: "ls" } },
    { type: "item.completed", item: { id: "i1", type: "command_execution", command: "ls", aggregated_output: "a", exit_code: 0, status: "completed" } },
    { type: "item.completed", item: { id: "i2", type: "reasoning", text: "hm" } },
    { type: "item.completed", item: { id: "i3", type: "agent_message", text: "done" } },
    { type: "error", message: "Reconnecting... 1/5" },
    { type: "turn.completed", usage: { input_tokens: 1 } },
    { type: "turn.failed", error: { message: "boom" } },
  ]);
  assert.deepEqual(got.map((l) => l?.kind ?? null), ["turn_started", null, "tool_call", "tool_result", null, "message", null, "turn_completed", "turn_failed"]);
  assert.equal(got[0]!.harness_session_id, "t-1");
  assert.deepEqual(got[8]!.payload, { reason: "boom" });
  assert.equal(codex.parse("not json"), null);
});

test("codex items become calls and results; a file change is a result alone; other items give none (P11.1 D1, Q65, Q69)", () => {
  const got = lines(codex, [
    { type: "item.started", item: { id: "c1", type: "command_execution", command: "ls", aggregated_output: "", status: "in_progress" } },
    { type: "item.completed", item: { id: "c1", type: "command_execution", command: "ls", aggregated_output: "a\nb", exit_code: 2, status: "completed" } },
    { type: "item.completed", item: { id: "f1", type: "file_change", changes: [{ path: "x.ts", kind: "update" }], status: "completed" } },
    { type: "item.started", item: { id: "m1", type: "mcp_tool_call", server: "linear", tool: "get", arguments: { id: 1 }, status: "in_progress" } },
    { type: "item.completed", item: { id: "m1", type: "mcp_tool_call", server: "linear", tool: "get", arguments: { id: 1 }, status: "failed", result: null, error: { message: "nope" } } },
    { type: "item.started", item: { id: "r1", type: "reasoning", text: "hm" } },
    { type: "item.started", item: { id: "w1", type: "web_search", query: "news" } },
  ]);
  assert.deepEqual(got.map((l) => l && { kind: l.kind, payload: l.payload }), [
    { kind: "tool_call", payload: { id: "c1", name: "shell", input: { command: "ls" } } },
    { kind: "tool_result", payload: { id: "c1", output: "a\nb", is_error: true } },
    { kind: "tool_result", payload: { id: "f1", output: "update x.ts", is_error: false } },
    { kind: "tool_call", payload: { id: "m1", name: "mcp__linear__get", input: { id: 1 } } },
    { kind: "tool_result", payload: { id: "m1", output: "nope", is_error: true } },
    null,
    { kind: "tool_call", payload: { id: "w1", name: "web_search", input: { query: "news" } } },
  ]);
});

