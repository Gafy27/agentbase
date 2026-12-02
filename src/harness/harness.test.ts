import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyAgentSpec, MemoryAgentStore, parseAgentSpec } from "../agent-spec/index.ts";
import { claudeCode } from "./claude-code.ts";
import { codex } from "./codex.ts";
import { harnessIssues } from "./issues.ts";
import { HarnessSpec } from "./spec.ts";

const EXAMPLE = readFileSync(new URL("../agent-spec/examples/support-triage.agent.yaml", import.meta.url), "utf8");
const parsed = parseAgentSpec(EXAMPLE);
assert.ok(parsed.ok);
const spec = HarnessSpec.parse(parsed.spec);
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
  const { args, config, dir } = run(claudeCode.command(spec, evil, null));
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
  assert.equal(after(run(claudeCode.command(spec, "again", "s-1")).args, "--resume"), "s-1");
});

test("codex: instructions file in a private home, MCP servers as overrides, headers filled from the environment (D4)", () => {
  const withServer = { ...asCodex, instructions: [{ content: { text: evil } }], mcp_servers: spec.mcp_servers };
  const { args, config, dir } = run(codex.command(withServer, "go", null), { LINEAR_TOKEN: "tok-en" });
  assert.equal(config, join(dir, ".agentbase/codex"));
  assert.equal(readFileSync(join(config, "AGENTS.md"), "utf8"), evil);
  assert.deepEqual(args.slice(0, 2), ["exec", "--json"]);
  assert.equal(after(args, "-c"), 'mcp_servers.linear={url="https://mcp.linear.app/mcp",http_headers={"Authorization"="Bearer tok-en"}}');
  assert.equal(args.at(-1), "go");
  assert.throws(() => readFileSync(join(dir, "pwned")));
});

test("codex resumes with the exec resume subcommand (D1)", () => {
  const { args } = run(codex.command(asCodex, "again", "t-1"));
  assert.deepEqual([args[0], args[1]], ["exec", "resume"]);
  assert.deepEqual(args.slice(-3), ["--", "t-1", "again"]);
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
    { type: "result", subtype: "success", is_error: false, result: "done", permission_denials: [{ tool_name: "Bash" }] },
    { type: "result", subtype: "success", is_error: true, result: "Invalid API key" },
  ]);
  assert.deepEqual(got.map((l) => l?.kind ?? null), ["turn_started", null, "message", null, null, "tool_call", "tool_result", "turn_completed", "turn_failed"]);
  assert.equal(got[0]!.harness_session_id, "s-1");
  assert.deepEqual(got[2]!.payload, { delta: "h" });
  assert.deepEqual(got[7]!.payload, { result: "done", permission_denials: [{ tool_name: "Bash" }] });
  assert.deepEqual(got[8]!.payload, { reason: "Invalid API key" });
  assert.equal(claudeCode.parse("Warning: something on stderr"), null);
});

test("codex output becomes P1.3 events (D6)", () => {
  const got = lines(codex, [
    { type: "thread.started", thread_id: "t-1" },
    { type: "turn.started" },
    { type: "item.started", item: { id: "i1", type: "command_execution", command: "ls" } },
    { type: "item.completed", item: { id: "i1", type: "command_execution", exit_code: 0 } },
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

test("apply rejects tool rules on a codex agent (D4, B-11) and accepts them on claude code", async () => {
  assert.deepEqual(harnessIssues(spec), []);
  assert.equal(harnessIssues({ ...spec, run: { ...spec.run, harness: "codex" } }).length, 1);
  const store = new MemoryAgentStore();
  const result = await applyAgentSpec(store, "org", EXAMPLE.replace("claude-code", "codex"));
  assert.ok(!result.ok && result.errors[0]!.path === "permissions");
  assert.ok((await applyAgentSpec(store, "org", EXAMPLE)).ok);
});
