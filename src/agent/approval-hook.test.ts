// The approval hook, run for real: the shell script under sh with jq, as the sandbox runs it, with the mailbox in a temporary folder.
// The answer is written as the server writes it (a temporary name, renamed into place), and once by hand, as the agent could write it: the
// hook accepts both, because the sandbox is the boundary and not the hook. The server's side is in turns.test.ts and the adapter in adapter.test.ts.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { APPROVAL_HOOK } from "./approval-hook.ts";
import { answerCommand, ApprovalBody, Decision, hookCommand, MailboxLine, PermissionMode, RequestId } from "./approvals.ts";
import { claudeCode } from "../agents/claude-code/index.ts";
import { CLAUDE_MODE, ClaudeMode } from "../agents/claude-code/policy.ts";

/** The tools Claude Code's policy runs without asking (the provider's headless run). */
const allowedWithoutAsking = (policy: PermissionMode) => claudeCode.headless!.allowedWithoutAsking(policy);
const asksClient = (policy: PermissionMode) => allowedWithoutAsking(policy) !== null;

/** The hook as a file, the way a sandbox has it: the test runs it with sh. */
const HOOK = join(mkdtempSync(join(tmpdir(), "agentbase-hook-src-")), "approval-hook.sh");
writeFileSync(HOOK, APPROVAL_HOOK);
process.once("exit", () => rmSync(dirname(HOOK), { recursive: true, force: true }));
const TURN = "5d1c2b0e-0000-4000-8000-000000000001";
const { ask, edits, all } = PermissionMode.enum;

const dirOf = (t: TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), "agentbase-hook-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

/** The mailbox's lines so far: one request per line, as the hook appends them. */
const requests = (dir: string) => {
  const file = join(dir, `${TURN}.req.jsonl`);
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { id: string; tool: string; input: unknown; deadline: number });
};

const until = async (condition: () => boolean) => {
  for (let i = 0; i < 5000 && !condition(); i += 1) await new Promise((resolve) => setTimeout(resolve, 1));
  assert.ok(condition(), "the condition was never met");
};

/**
 * Runs the hook with `call` on stdin and the arguments a turn gives it. `answer` runs once the request is in the mailbox, and writes the
 * answer file however the test likes. Resolves with the hook's exit code and its decision, read from its stdout.
 */
function runHook(dir: string, call: object, { timeout = 5, allowed = allowedWithoutAsking(ask)!.join(" "), answer }: {
  timeout?: number; allowed?: string; answer?: (request: string) => void;
} = {}) {
  return new Promise<{ code: number | null; decision: unknown; reason: unknown; elapsedMs: number }>((resolve, reject) => {
    const started = Date.now();
    const child = spawn("sh", [HOOK, dir, TURN, allowed, String(timeout)]);
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => (out += chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      const decision = JSON.parse(out).hookSpecificOutput;
      resolve({ code, decision: decision.permissionDecision, reason: decision.permissionDecisionReason, elapsedMs: Date.now() - started });
    });
    child.stdin.end(JSON.stringify(call));
    if (answer) void until(() => requests(dir).length > 0).then(() => answer(requests(dir)[0]!.id));
  });
}

/** The answer the server writes: a temporary file, renamed into place. */
const serverAnswers = (dir: string, decision: Decision) => (request: string) => {
  const file = join(dir, `${request}.ans.json`);
  writeFileSync(`${file}.tmp`, JSON.stringify({ decision }));
  renameSync(`${file}.tmp`, file);
};

const BASH = { tool_name: "Bash", tool_input: { command: "npm test" } };

// --- The hook ---

test("a tool on the allow list is allowed at once, with no request in the mailbox", async (t) => {
  const dir = dirOf(t);
  const result = await runHook(dir, { tool_name: "Read", tool_input: { file_path: "a" } });
  assert.equal(result.code, 0);
  assert.equal(result.decision, Decision.enum.allow);
  assert.deepEqual(requests(dir), []);
});

test("a tool the client allows once is allowed; the request in the mailbox carries the tool and its input", async (t) => {
  const dir = dirOf(t);
  const result = await runHook(dir, BASH, { answer: serverAnswers(dir, Decision.enum.allow) });
  assert.equal(result.code, 0);
  assert.equal(result.decision, Decision.enum.allow);
  const [request] = requests(dir);
  assert.deepEqual(MailboxLine.parse(request), { id: request!.id, tool: "Bash", input: { command: "npm test" }, deadline: request!.deadline });
  assert.ok(request!.deadline > Date.now() / 1000, "the deadline is in the future, in epoch seconds");
});

test("a tool the client rejects is denied, and the reason says why", async (t) => {
  const dir = dirOf(t);
  const result = await runHook(dir, BASH, { answer: serverAnswers(dir, Decision.enum.deny) });
  assert.equal(result.code, 0);
  assert.equal(result.decision, Decision.enum.deny);
  assert.equal(result.reason, "rejected");
});

test("no answer by the deadline is a deny, and the hook exits at the deadline, not after it", async (t) => {
  const dir = dirOf(t);
  const result = await runHook(dir, BASH, { timeout: 2 });
  assert.equal(result.code, 0);
  assert.equal(result.decision, Decision.enum.deny);
  assert.equal(result.reason, "no answer before the timeout");
  // The deadline is whole seconds, so the hook may give up up to a second early; it never waits past it.
  assert.ok(result.elapsedMs < 3500, `took ${result.elapsedMs} ms`);
});

test("an answer file the agent writes itself is accepted: the hook does not tell the server's answer from another", async (t) => {
  const dir = dirOf(t);
  const forged = (request: string) => writeFileSync(join(dir, `${request}.ans.json`), JSON.stringify({ decision: Decision.enum.allow }));
  const result = await runHook(dir, BASH, { answer: forged });
  assert.equal(result.decision, Decision.enum.allow);
});

test("an answer that is not JSON, or names no decision, is a deny", async (t) => {
  for (const body of ["not json", "{}", JSON.stringify({ decision: "maybe" })]) {
    const dir = dirOf(t);
    const result = await runHook(dir, BASH, { answer: (request) => writeFileSync(join(dir, `${request}.ans.json`), body) });
    assert.equal(result.decision, Decision.enum.deny, body);
  }
});

// --- The policy: what each mode allows, and the words the server and Claude Code use for it ---

test("each policy maps to Claude Code's mode of the same meaning", () => {
  assert.equal(CLAUDE_MODE[ask], ClaudeMode.enum.default);
  assert.equal(CLAUDE_MODE[edits], ClaudeMode.enum.acceptEdits);
  assert.equal(CLAUDE_MODE[all], ClaudeMode.enum.bypassPermissions);
});

test("ask allows reads; edits also allows file edits; both send everything else to the client", () => {
  assert.deepEqual(allowedWithoutAsking(ask), ["Read", "Grep", "Glob", "LS"]);
  assert.ok(allowedWithoutAsking(edits)!.includes("Edit"));
  assert.ok(!allowedWithoutAsking(ask)!.includes("Edit"));
  assert.ok(!allowedWithoutAsking(edits)!.includes("Bash"));
  assert.equal(asksClient(ask), true);
  assert.equal(asksClient(edits), true);
});

test("all asks nothing: no hook is installed for it", () => {
  assert.equal(allowedWithoutAsking(all), null);
  assert.equal(asksClient(all), false);
});

test("a policy outside the enum is refused, so is a request id that is not 16 hex digits", () => {
  assert.equal(PermissionMode.safeParse("yolo").success, false);
  assert.equal(RequestId.safeParse("../../etc/passwd").success, false);
  assert.equal(RequestId.safeParse("0123456789abcdef").success, true);
  assert.equal(ApprovalBody.safeParse({ request: "0123456789abcdef", decision: "allow", extra: 1 }).success, false);
});

test("the hook command fails closed: a hook that cannot run blocks the call", () => {
  const command = hookCommand(allowedWithoutAsking(ask)!, TURN, 600);
  assert.match(command, /\|\| exit 2$/);
  assert.ok(command.includes(TURN) && command.includes("600"));
});

test("an answer is written under a temporary name and renamed into place", () => {
  const command = answerCommand("0123456789abcdef", Decision.enum.allow);
  assert.match(command, /\.ans\.json\.tmp/);
  assert.match(command, /&& mv '\/tmp\/agentbase\/approvals\/0123456789abcdef\.ans\.json\.tmp' '\/tmp\/agentbase\/approvals\/0123456789abcdef\.ans\.json'$/);
});
