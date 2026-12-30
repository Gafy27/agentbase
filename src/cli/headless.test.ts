// `<agent> <machine> --headless --prompt <text>`: one turn, its events printed as text, its answer last, and the turn's exit code. The
// CLI runs as its own process with HOME set to a temporary directory; the service is a fake in this process that speaks the headless routes.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { StoredEvent } from "../agent/events.ts";
import { ANSWER_HEADER, outcomeOf, renderEvent } from "./headless.ts";

const BIN = fileURLToPath(new URL("./bin.ts", import.meta.url));
const TOKEN = "test-token";
const SESSION = "11111111-1111-4111-8111-111111111111";
const TURN = "22222222-2222-4222-8222-222222222222";

interface Result { status: number | null; stdout: string; stderr: string }
interface Call { method: string; path: string; body: unknown }

/** Runs the CLI as its own process against `url`. Async: the fake service runs in this process and must keep answering. */
function cli(t: { after: (fn: () => void) => void }, url: string, ...args: string[]): Promise<Result> {
  const home = mkdtempSync(join(tmpdir(), "agentbase-headless-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const child = spawn(process.execPath, [BIN, ...args], {
    env: { PATH: process.env.PATH, HOME: home, AGENTBASE_URL: url, AGENTBASE_TOKEN: TOKEN }, stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  return new Promise((resolve) => child.on("close", (status) => resolve({ status, stdout, stderr })));
}

const readBody = async (req: IncomingMessage): Promise<unknown> => {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  return raw === "" ? undefined : JSON.parse(raw);
};

/** A fake service: one machine `dev` with one earlier claude session, and a turn whose events are `events`. Every call is recorded. */
async function fakeService(t: { after: (fn: () => void) => void }, events: StoredEvent[]): Promise<{ url: string; calls: Call[] }> {
  const calls: Call[] = [];
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const body = await readBody(req);
    const path = req.url ?? "";
    calls.push({ method: req.method ?? "", path, body });
    const json = (status: number, value: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return json(401, { error: "unauthorized" });
    if (req.method === "POST" && path === "/agent-sessions") {
      return json(201, { id: SESSION, machine: { name: "dev", kind: "sandbox", state: "running" }, model: "m", models: [{ id: "m", name: "M" }] });
    }
    if (req.method === "GET" && path === "/machines/dev/sessions") {
      return json(200, [{ id: SESSION, agent: "claude-code", repo: null, model: null, policy: "ask", ended_at: null, created_at: "2026-12-01T00:00:00Z" }]);
    }
    if (req.method === "POST" && path === `/agent-sessions/${SESSION}/turns`) return json(202, { turn: TURN, state: "running" });
    if (req.method === "GET" && path.startsWith(`/agent-sessions/${SESSION}/events?`)) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const e of events) res.write(`id: ${e.id}\nevent: ${e.kind}\ndata: ${JSON.stringify(e)}\n\n`);
      return res.end();
    }
    if (req.method === "POST" && (path === "/agent-session/end" || path === `/agent-sessions/${SESSION}/approvals`)) return res.writeHead(204).end();
    json(404, { error: `no route ${req.method} ${path}` });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  return { url: `http://127.0.0.1:${address.port}`, calls };
}

const NORMAL: StoredEvent[] = [
  { id: 1, kind: "status", status: "started" },
  { id: 2, kind: "text", text: "Let me look." },
  { id: 3, kind: "tool_start", tool_id: "t1", name: "Read", tool_kind: "read", input: { path: "README.md" } },
  { id: 4, kind: "tool_end", tool_id: "t1", status: "completed", output: "# app" },
  { id: 5, kind: "text", text: "The README is a title." },
  { id: 6, kind: "turn_end", reason: "end_turn" },
];

test("a turn's events print as plain text, and only its text after the last tool call is the answer", () => {
  assert.deepEqual(NORMAL.map(renderEvent), [
    "[status] started", "Let me look.", `[tool] Read {"path":"README.md"}`, "[tool completed] # app", "The README is a title.", "[turn end] end_turn",
  ]);
  assert.equal(renderEvent({ id: 7, kind: "thinking", text: "hmm" }), undefined, "thinking is not printed");
  assert.deepEqual(outcomeOf(NORMAL), { answer: "The README is a title.", code: 0 });
});

test("a turn that fails, is cancelled or never ends exits non-zero", () => {
  assert.equal(outcomeOf([{ id: 1, kind: "error", code: "turn_failed", message: "boom" }]).code, 1);
  assert.equal(outcomeOf([{ id: 1, kind: "text", text: "partial" }, { id: 2, kind: "turn_end", reason: "cancelled" }]).code, 1);
  assert.equal(outcomeOf([{ id: 1, kind: "text", text: "partial" }]).code, 1);
});

test("--headless makes a session, sends one turn, streams its events, prints the answer and exits 0; the terminal path is never asked", async (t) => {
  const { url, calls } = await fakeService(t, NORMAL);
  const res = await cli(t, url, "claude", "dev", "--headless", "--prompt", "what is in the README?", "--repo", "https://github.com/you/app.git");
  assert.equal(res.status, 0, res.stderr);
  const lines = res.stdout.trimEnd().split("\n");
  assert.deepEqual(lines.slice(0, 6), NORMAL.map(renderEvent));
  assert.deepEqual(lines.slice(6), [ANSWER_HEADER, "The README is a title."]);
  const create = calls.find((c) => c.path === "/agent-sessions");
  assert.deepEqual(create?.body, { machine: "dev", agent: "claude-code", repo: "https://github.com/you/app.git", policy: "edits" });
  assert.deepEqual(calls.filter((c) => c.path.endsWith("/turns")).map((c) => c.body), [{ text: "what is in the README?" }], "exactly one turn");
  assert.ok(calls.some((c) => c.path.startsWith(`/agent-sessions/${SESSION}/events?`) && c.path.includes(`turn=${TURN}`)), "follows its own turn");
  assert.deepEqual(calls.find((c) => c.path === "/agent-session/end")?.body, { name: "dev", session: SESSION }, "ended as the interactive path ends it");
  assert.ok(!calls.some((c) => c.path === "/agent-session" || c.path === "/agent-session/ssh"), "no terminal session is started");
});

test("-p with --resume picks up the machine's session and makes none; a failed turn exits 1 and denies the approval it could not ask", async (t) => {
  const { url, calls } = await fakeService(t, [
    { id: 1, kind: "approval_request", request: "0123456789abcdef", tool: "Bash", tool_kind: "execute", input: { command: "rm -rf /" } },
    { id: 2, kind: "error", code: "turn_failed", message: "boom" },
  ]);
  const res = await cli(t, url, "claude", "dev", "--headless", "-p", "go on", "--resume", SESSION);
  assert.equal(res.status, 1);
  assert.match(res.stdout, /\[error\] turn_failed: boom/);
  assert.match(res.stderr, new RegExp(`--resume ${SESSION}`));
  assert.ok(!calls.some((c) => c.method === "POST" && c.path === "/agent-sessions"), "a resumed session is not made again");
  assert.deepEqual(calls.find((c) => c.path.endsWith("/approvals"))?.body, { request: "0123456789abcdef", decision: "deny" });
});

test("--headless refuses a missing prompt, an unknown session, and --repo with --resume, before any turn", async (t) => {
  const { url, calls } = await fakeService(t, NORMAL);
  const noPrompt = await cli(t, url, "claude", "dev", "--headless");
  assert.equal(noPrompt.status, 1);
  assert.match(noPrompt.stderr, /--headless needs --prompt <text> \(or -p <text>\)/);
  const unknown = await cli(t, url, "claude", "dev", "--headless", "-p", "hi", "--resume", "33333333-3333-4333-8333-333333333333");
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /no session 33333333-3333-4333-8333-333333333333 on dev/);
  const both = await cli(t, url, "claude", "dev", "--headless", "-p", "hi", "--resume", SESSION, "--repo", "https://github.com/you/app.git");
  assert.equal(both.status, 1);
  assert.match(both.stderr, /a repo is set when a session starts, not when it resumes/);
  assert.ok(!calls.some((c) => c.path.endsWith("/turns")));
});
