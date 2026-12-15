// The agent-session routes over HTTP (P21.3 steps 2 and 4): a session, a turn, the 409 for a second turn, cancel, the SSE stream and its
// resume, and the /machines view. The provider is a fake sandbox whose process prints a fixed log and stays alive until it is cancelled.

import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { randomBytes } from "node:crypto";
import { Config } from "../config.ts";
import { tempDb } from "../test-db.ts";
import { fakeSandbox } from "../session/fake-sandbox.ts";
import { createServer } from "./server.ts";
import { DeviceHub } from "./device.ts";

const TOKEN = randomBytes(32).toString("base64url");
const probe = async (_provider: string, key: string) => { if (key !== "e2b-good-key") throw new Error(`unknown key ${key}`); };
const CREDENTIALS = JSON.stringify({ claudeAiOauth: { accessToken: "sk-ant-oat01-x", refreshToken: "sk-ant-ort01-y", expiresAt: Date.now() + 3_600_000 } });
const LOG = [
  { type: "system", subtype: "init", session_id: "s" },
  { type: "assistant", message: { content: [{ type: "text", text: "hello from the sandbox" }] } },
].map((line) => `${JSON.stringify(line)}\n`).join("");

/** A fake provider: a sandbox that runs any process, which prints LOG and then stays alive until it is killed. */
function liveProvider() {
  const base = fakeSandbox().adapter;
  return {
    ...base,
    start: async () => ({ pid: "7", logPath: "/tmp/agentbase/x.log" }),
    poll: async (_id: string, _pid: string, _path: string, offset: number) => ({ alive: true, chunk: Buffer.from(LOG).subarray(offset) }),
    kill: async () => undefined,
  };
}

async function setup(t: { after: (fn: () => void) => void }) {
  const db = tempDb();
  const config = Config.parse({
    dataDir: db.dir, token: TOKEN, sealKey: randomBytes(32).toString("base64"),
    timeouts: { turnPollMs: 1, turnPollMaxMs: 5, eventStreamMs: 1 },
  });
  const server = createServer(db, { config, secret: Buffer.alloc(32, 1), probe, sandbox: () => liveProvider(), hub: new DeviceHub() }).listen(0);
  t.after(() => {
    server.close();
    db.close();
  });
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(base + path, {
      method, headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, text, body: text && res.headers.get("content-type")?.includes("json") ? JSON.parse(text) as any : undefined };
  };
  assert.equal((await call("POST", "/providers", { provider: "e2b", key: "e2b-good-key" })).status, 201);
  assert.equal((await call("POST", "/subscriptions", { provider: "anthropic", credentials: CREDENTIALS })).status, 201);
  assert.equal((await call("POST", "/machines", { name: "dev", provider: "e2b" })).status, 201);
  return { call };
}

/** The SSE frames of a body: each frame's id and data, in order. */
const frames = (text: string) => text.split("\n\n").filter(Boolean).map((frame) => {
  const id = frame.split("\n").find((l) => l.startsWith("id: "))!.slice(4);
  const data = JSON.parse(frame.split("\n").find((l) => l.startsWith("data: "))!.slice(6));
  return { id: Number(id), data };
});

test("a session takes one turn at a time: a second is 409, cancel ends the first, and the stream gives its events in order", async (t) => {
  const { call } = await setup(t);
  const made = await call("POST", "/agent-sessions", { machine: "dev", model: "claude-opus-5-5" });
  assert.equal(made.status, 201);
  assert.deepEqual(made.body.machine, { name: "dev", kind: "sandbox", state: "suspended" });
  const session = made.body.id as string;

  const turn = await call("POST", `/agent-sessions/${session}/turns`, { text: "hi" });
  assert.equal(turn.status, 202);
  assert.equal(turn.body.state, "running");
  assert.equal((await call("POST", `/agent-sessions/${session}/turns`, { text: "again" })).status, 409);

  // The process prints its log and keeps running; the stream shows what was printed so far, then cancel ends the turn.
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal((await call("POST", `/agent-sessions/${session}/cancel`)).status, 204);

  const stream = await call("GET", `/agent-sessions/${session}/events?after=0`);
  assert.equal(stream.status, 200);
  const all = frames(stream.text);
  assert.deepEqual(all.map((f) => f.data.kind), ["status", "text", "turn_end"]);
  assert.equal(all[1]!.data.text, "hello from the sandbox");
  assert.deepEqual(all.at(-1)!.data, { id: all.at(-1)!.id, kind: "turn_end", reason: "cancelled" });
  assert.deepEqual(all.map((f) => f.id), [...all.map((f) => f.id)].sort((a, b) => a - b), "ids ascend");

  const resumed = frames((await call("GET", `/agent-sessions/${session}/events?after=${all[0]!.id}`)).text);
  assert.deepEqual(resumed.map((f) => f.id), all.slice(1).map((f) => f.id), "resuming after an id gives the rest, with no repeat");
});

test("an unknown session is a 404, and a new one can be ended", async (t) => {
  const { call } = await setup(t);
  const made = await call("POST", "/agent-sessions", { machine: "dev" });
  assert.equal((await call("GET", `/agent-sessions/${crypto.randomUUID()}/events`)).status, 404);
  assert.equal((await call("POST", `/agent-sessions/${crypto.randomUUID()}/turns`, { text: "x" })).status, 404);
  assert.equal((await call("POST", `/agent-sessions/${made.body.id}/end`)).status, 204);
  assert.equal((await call("POST", `/agent-sessions/${made.body.id}/turns`, { text: "after end" })).status, 409);
});

test("a machine names its kind and its state; a turn with no text is refused", async (t) => {
  const { call } = await setup(t);
  const [machine] = (await call("GET", "/machines")).body;
  assert.deepEqual([machine.name, machine.kind, machine.state], ["dev", "sandbox", "suspended"]);
  const session = (await call("POST", "/agent-sessions", { machine: "dev" })).body.id;
  assert.equal((await call("POST", `/agent-sessions/${session}/turns`, { text: "" })).status, 400);
});

test("a session takes a permission policy: an unknown one is a 400; an answer with a bad request id is a 400, and with no turn running a 409", async (t) => {
  const { call } = await setup(t);
  assert.equal((await call("POST", "/agent-sessions", { machine: "dev", policy: "yolo" })).status, 400);
  const edits = await call("POST", "/agent-sessions", { machine: "dev", policy: "edits" });
  assert.equal(edits.status, 201);
  assert.equal((await call("POST", `/agent-sessions/${edits.body.id}/approvals`, { request: "../etc", decision: "allow" })).status, 400);
  assert.equal((await call("POST", `/agent-sessions/${edits.body.id}/approvals`, { request: "0123456789abcdef", decision: "allow" })).status, 409);
});

test("the check names each cause that would stop a session: here Claude is missing in the sandbox, and an unknown machine is a 404 with its cause (P21.5)", async (t) => {
  const { call } = await setup(t);
  const checked = await call("POST", "/machines/dev/check");
  assert.equal(checked.status, 200);
  assert.deepEqual(checked.body.machine, { name: "dev", kind: "sandbox", state: "ready" });
  // The fake sandbox prints nothing for `command -v claude`, so the one finding is that the agent is not installed on the machine.
  assert.deepEqual(checked.body.findings, [{ cause: "agent_missing", detail: "dev", agent: "claude" }]);

  // `?agent=` checks for another agent: no grok login is stored, and its binary is not in the sandbox either. An unknown agent is refused.
  const grok = await call("POST", "/machines/dev/check?agent=grok");
  assert.deepEqual(grok.body.findings, [{ cause: "login_missing", detail: "dev", agent: "grok" }, { cause: "agent_missing", detail: "dev", agent: "grok" }]);
  assert.equal((await call("POST", "/machines/dev/check?agent=nope")).status, 400);

  const unknown = await call("POST", "/machines/nope/check");
  assert.equal(unknown.status, 404);
  assert.equal(unknown.body.cause, "unknown_machine");
});

test("a session the server holds is read back with its model and the models its agent runs; an unknown one is a 404, an ended one a 409", async (t) => {
  const { call } = await setup(t);
  const made = await call("POST", "/agent-sessions", { machine: "dev", model: "claude-sonnet-5-5" });
  const session = made.body.id as string;

  const read = await call("GET", `/agent-sessions/${session}`);
  assert.equal(read.status, 200);
  assert.equal(read.body.id, session);
  assert.equal(read.body.model, "claude-sonnet-5-5");
  assert.deepEqual(read.body.models.map((m: { id: string }) => m.id), ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"]);

  assert.equal((await call("GET", `/agent-sessions/${crypto.randomUUID()}`)).status, 404);
  assert.equal((await call("POST", `/agent-sessions/${session}/end`)).status, 204);
  assert.equal((await call("GET", `/agent-sessions/${session}`)).status, 409);
});

test("a stream that names a turn sends only that turn's events, not an earlier turn's end; a turn of another session is a 404", async (t) => {
  const { call } = await setup(t);
  const session = (await call("POST", "/agent-sessions", { machine: "dev" })).body.id as string;
  const turns: string[] = [];
  for (const text of ["one", "two"]) {
    turns.push((await call("POST", `/agent-sessions/${session}/turns`, { text })).body.turn as string);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal((await call("POST", `/agent-sessions/${session}/cancel`)).status, 204);
  }
  const all = frames((await call("GET", `/agent-sessions/${session}/events?after=0`)).text);
  const own = frames((await call("GET", `/agent-sessions/${session}/events?after=0&turn=${turns[1]}`)).text);
  assert.equal(all.filter((f) => f.data.kind === "turn_end").length, 2, "the session's stream has both turns");
  assert.equal(own.filter((f) => f.data.kind === "turn_end").length, 1, "the turn's stream has its own end only");
  assert.ok(own[0]!.id > all.find((f) => f.data.kind === "turn_end")!.id, "every event comes after the first turn's end");

  const other = (await call("POST", "/agent-sessions", { machine: "dev" })).body.id as string;
  assert.equal((await call("GET", `/agent-sessions/${other}/events?turn=${turns[1]}`)).status, 404);
});
