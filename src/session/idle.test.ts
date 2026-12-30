import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { Config } from "../config.ts";
import { seal } from "../credentials/vault.ts";
import { memoryBuildLock } from "../sandbox/provision.ts";
import type { SandboxRecord } from "../sandbox/record.ts";
import type { SandboxAdapter } from "../ports.ts";
import { activityLines, type ServiceAde, type ServiceAdeDef } from "../ades/core.ts";
import { addAgentSession, addTurn, createMachine, getMachine, putConnection, setMachineRunning } from "../storage/store.ts";
import { tempDb } from "../test-db.ts";
import { assess, holdMachine, idleCheck, parseActivity, type Activity } from "./idle.ts";
import { runningSandbox, type SessionDeps } from "./interactive.ts";

const MIN = 60_000;
const STALE = 60 * MIN;
const quiet: Activity = { terminals: [], ades: new Map() };
const t3 = (busy: boolean, seq: number): Activity => ({ terminals: [], ades: new Map([["t3", { busy, seq }]]) });

test("the activity output is read per tmux session and per paired ADE; an ADE the output leaves out or does not parse failed", () => {
  const out = [
    "agentbase-tmux 1 1700000000",
    "agentbase-tmux 0 1700000500",
    "agentbase-tmux junk",
    'agentbase-ade t3 {"busy":false,"reason":"no active runs","seq":42}',
    "agentbase-ade other failed",
    "noise",
  ].join("\n");
  const a = parseActivity(out, ["t3", "other", "missing"]);
  assert.deepEqual(a.terminals, [{ attached: 1, activity: 1700000000 }, { attached: 0, activity: 1700000500 }]);
  assert.deepEqual([...a.ades], [["t3", { busy: false, seq: 42 }], ["other", null], ["missing", null]]);
});

test("a first look is a change: nothing is idle before a full idle time has passed under this server", () => {
  const v = assess(quiet, undefined, { now: 1000, working: false, staleMs: STALE });
  assert.deepEqual(v, { kind: "idle", seen: v.seen, since: 1000 });
});

test("an ADE whose event counter moves is in use; once it stands still, the machine is idle since the last move", () => {
  const first = assess(t3(false, 1), undefined, { now: 0, working: false, staleMs: STALE });
  const moved = assess(t3(false, 2), first.seen, { now: 5 * MIN, working: false, staleMs: STALE });
  assert.equal(moved.kind, "idle");
  assert.equal(moved.kind === "idle" && moved.since, 5 * MIN, "the move resets the idle time");
  const still = assess(t3(false, 2), moved.seen, { now: 20 * MIN, working: false, staleMs: STALE });
  assert.equal(still.kind === "idle" && still.since, 5 * MIN);
});

test("an ADE that says busy keeps the machine up, until it has said so unchanged for the stale time", () => {
  const first = assess(t3(true, 7), undefined, { now: 0, working: false, staleMs: STALE });
  assert.equal(first.kind, "in-use");
  const later = assess(t3(true, 7), first.seen, { now: STALE - 1, working: false, staleMs: STALE });
  assert.equal(later.kind, "in-use");
  const stale = assess(t3(true, 7), later.seen, { now: STALE, working: false, staleMs: STALE });
  assert.equal(stale.kind === "idle" && stale.since, 0, "a run left marked active with no events since counts as idle from its last event");
});

test("an attached terminal keeps the machine up while it prints; one left attached with no output goes stale", () => {
  const attached = (activity: number): Activity => ({ terminals: [{ attached: 1, activity }], ades: new Map() });
  const a = assess(attached(100), undefined, { now: 0, working: false, staleMs: STALE });
  const b = assess(attached(200), a.seen, { now: 50 * MIN, working: false, staleMs: STALE });
  const c = assess(attached(200), b.seen, { now: 50 * MIN + STALE - 1, working: false, staleMs: STALE });
  assert.equal(c.kind, "in-use");
  const d = assess(attached(200), c.seen, { now: 50 * MIN + STALE, working: false, staleMs: STALE });
  assert.equal(d.kind === "idle" && d.since, 50 * MIN);
});

test("a probe that fails counts as a sign of work, not as idle, until it has failed unchanged for the stale time", () => {
  const failed: Activity = { terminals: [], ades: new Map([["t3", null]]) };
  const a = assess(failed, undefined, { now: 0, working: false, staleMs: STALE });
  assert.equal(a.kind, "in-use");
  assert.equal(assess(failed, a.seen, { now: STALE, working: false, staleMs: STALE }).kind, "idle");
});

test("a running turn or the server's own work keeps the machine up, and the server's work counts as use when it ends", () => {
  assert.equal(assess(quiet, undefined, { now: 0, working: true, staleMs: STALE }).kind, "in-use");
  const v = assess(quiet, { fingerprint: JSON.stringify({ terminals: [], ades: [] }), changedAt: 0 }, { now: 30 * MIN, working: false, lastUse: 25 * MIN, staleMs: STALE });
  assert.equal(v.kind === "idle" && v.since, 25 * MIN);
});

test("the activity lines print the probe's verdict, or failed when the probe fails or is missing", () => {
  const home = mkdtempSync(join(tmpdir(), "idle-home-"));
  const probes = mkdtempSync(join(tmpdir(), "idle-probes-"));
  const def = { name: "t3", probeRuntime: "node" } as unknown as ServiceAdeDef;
  const svc = { probeDir: probes } as unknown as ServiceAde;
  const run = () => execFileSync("sh", ["-c", activityLines(def, svc)], { env: { ...process.env, HOME: home }, encoding: "utf8" });
  assert.equal(run(), "agentbase-ade t3 failed\n", "no probe installed");
  writeFileSync(join(probes, "t3"), 'if (!process.env.AGENTBASE_BASE_DIR) process.exit(3); console.log(JSON.stringify({ busy: false, reason: "no active runs", seq: 9 }));\n');
  chmodSync(join(probes, "t3"), 0o755);
  assert.equal(run(), 'agentbase-ade t3 {"busy":false,"reason":"no active runs","seq":9}\n');
  writeFileSync(join(probes, "t3"), "process.exit(1);\n");
  assert.equal(run(), "agentbase-ade t3 failed\n", "a probe that fails");
});

const KEY = randomBytes(32);
const SANDBOX: SandboxRecord = { provider: "e2b", cpu: 2, memory_gib: 4, timeout_minutes: 10, image: null, connection: null };

/** A provider with sandboxes in a state; `output` is what the activity script prints on each sandbox. */
function fakeProvider() {
  const calls: string[] = [];
  const states = new Map<string, "running" | "paused">();
  const output = new Map<string, string>();
  let failRun = false;
  const adapter = {
    imageTag: "agentbase-test",
    async ensureImage() {},
    async create() { states.set("new-1", "running"); calls.push("create"); return "new-1"; },
    async suspend(id: string) { calls.push(`suspend:${id}`); states.set(id, "paused"); },
    async resume(id: string) { calls.push(`resume:${id}`); states.set(id, "running"); },
    async list() { return [...states].map(([id, state]) => ({ id, tag: "", state })); },
    async run(id: string) {
      calls.push(`run:${id}`);
      if (failRun) throw new Error("exec failed");
      return output.get(id) ?? "";
    },
    async runAsRoot() { return ""; },
  };
  return { calls, states, output, adapter: adapter as unknown as SandboxAdapter, failRuns: () => { failRun = true; } };
}

function setup(t: { after: (fn: () => void) => void }) {
  const db = tempDb();
  t.after(db.close);
  const { user } = db;
  createMachine(db, user, "dev", SANDBOX);
  putConnection(db, user, "e2b", "default", seal(KEY, "e2b-test-key"));
  const fake = fakeProvider();
  fake.states.set("sbx-1", "running");
  setMachineRunning(db, user, "dev", "sbx-1");
  const deps: SessionDeps = {
    secret: KEY, tools: { env: Config.parse({}).connectors, router: null, composio: Config.parse({}).composio },
    sandbox: () => fake.adapter, defaultAgent: "claude-code", buildLock: memoryBuildLock(),
  };
  const lines: string[] = [];
  const check = idleCheck(db, deps, user, Config.parse({}), (l) => lines.push(l));
  return { db, user, deps, fake, check, lines };
}

test("a machine with nothing on it is paused once its idle time has passed, and is recorded paused", async (t) => {
  const { db, user, fake, check, lines } = setup(t);
  await check.run(0);
  await check.run(9 * MIN);
  assert.equal(getMachine(db, user, "dev").state, "running", "not before the machine's 10 idle minutes");
  await check.run(10 * MIN);
  assert.equal(getMachine(db, user, "dev").state, "paused");
  assert.equal(fake.states.get("sbx-1"), "paused");
  assert.deepEqual(lines, ["machine dev: paused after 10 idle minutes"]);
  await check.run(11 * MIN);
  assert.equal(fake.calls.filter((c) => c.startsWith("run:")).length, 3, "a paused machine is not run on, so the check never wakes it");
});

test("a paused machine the provider runs again is recorded running, and paused again after its idle time", async (t) => {
  const { db, user, fake, check } = setup(t);
  await check.run(0);
  await check.run(10 * MIN);
  assert.equal(getMachine(db, user, "dev").state, "paused");
  fake.states.set("sbx-1", "running"); // resumed outside the store, as a relay does
  await check.run(11 * MIN);
  assert.equal(getMachine(db, user, "dev").state, "running");
  await check.run(20 * MIN);
  assert.equal(fake.states.get("sbx-1"), "running", "it gets a full idle time again");
  await check.run(21 * MIN);
  assert.equal(fake.states.get("sbx-1"), "paused");
});

test("T3 events keep a machine up; once they stop, it pauses after its idle time", async (t) => {
  const { db, user, fake, check } = setup(t);
  db.query("UPDATE machines SET paired_ades = ? WHERE name = 'dev'", [JSON.stringify(["t3"])]);
  const say = (seq: number) => fake.output.set("sbx-1", `agentbase-ade t3 {"busy":false,"seq":${seq}}`);
  for (let minute = 0; minute <= 30; minute += 5) {
    say(minute);
    await check.run(minute * MIN);
  }
  assert.equal(getMachine(db, user, "dev").state, "running");
  await check.run(39 * MIN);
  assert.equal(getMachine(db, user, "dev").state, "running");
  await check.run(40 * MIN);
  assert.equal(getMachine(db, user, "dev").state, "paused");
});

test("a running turn keeps the machine up, and it is not even run on", async (t) => {
  const { db, user, fake, check } = setup(t);
  const machine = getMachine(db, user, "dev");
  addAgentSession(db, user, machine.id, "11111111-1111-4111-8111-111111111111", "claude-code", null);
  addTurn(db, user, "11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222", "hi");
  await check.run(0);
  await check.run(60 * MIN);
  assert.equal(getMachine(db, user, "dev").state, "running");
  assert.equal(fake.calls.some((c) => c.startsWith("run:")), false);
});

test("a machine whose turn has just ended gets its full idle time from then, not from before the turn", async (t) => {
  const { db, user, check } = setup(t);
  const machine = getMachine(db, user, "dev");
  await check.run(0);
  addAgentSession(db, user, machine.id, "11111111-1111-4111-8111-111111111111", "claude-code", null);
  addTurn(db, user, "11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222", "hi");
  await check.run(30 * MIN);
  db.query("UPDATE turns SET state = 'done'");
  await check.run(31 * MIN);
  assert.equal(getMachine(db, user, "dev").state, "running", "the turn was running 1 minute ago");
  await check.run(40 * MIN);
  assert.equal(getMachine(db, user, "dev").state, "paused");
});

test("a machine the server is working on is not paused, and the work counts as use", async (t) => {
  const { db, user, check } = setup(t);
  const machine = getMachine(db, user, "dev");
  await check.run(0);
  let release!: () => void;
  const work = holdMachine(machine.id, () => new Promise<void>((done) => (release = done)));
  await check.run(20 * MIN);
  assert.equal(getMachine(db, user, "dev").state, "running");
  release();
  await work;
  await check.run(Date.now() + 9 * MIN);
  assert.equal(getMachine(db, user, "dev").state, "running", "the idle time counts from the end of the work");
  await check.run(Date.now() + 10 * MIN + 1000);
  assert.equal(getMachine(db, user, "dev").state, "paused");
});

test("a sandbox the provider paused is recorded paused and not run on; one that cannot be checked is left running and logged once", async (t) => {
  const { db, user, fake, check, lines } = setup(t);
  fake.failRuns();
  await check.run(0);
  await check.run(30 * MIN);
  assert.equal(getMachine(db, user, "dev").state, "running");
  assert.deepEqual(lines, ["machine dev: not checked for idle: exec failed"]);
  fake.states.set("sbx-1", "paused");
  await check.run(31 * MIN);
  assert.equal(getMachine(db, user, "dev").state, "paused");
});

test("a session or turn on a machine the idle check paused starts the same sandbox again, not a new one", async (t) => {
  const { db, user, deps, fake, check } = setup(t);
  await check.run(0);
  await check.run(10 * MIN);
  assert.equal(getMachine(db, user, "dev").state, "paused");
  const id = await runningSandbox(db, deps, fake.adapter, user, getMachine(db, user, "dev"));
  assert.equal(id, "sbx-1");
  assert.equal(getMachine(db, user, "dev").state, "running");
  assert.ok(fake.calls.includes("resume:sbx-1"));
  assert.ok(!fake.calls.includes("create"));
});

test("start schedules the repeating pass on the jobs port, runs it when due, and stop drops it", async (t) => {
  const { check, lines } = setup(t);
  const handlers = new Map<string, () => Promise<void> | void>();
  const scheduled = new Map<string, number>();
  const jobs = {
    on: (name: string, handler: () => Promise<void> | void) => void handlers.set(name, handler),
    schedule: (name: string, at: number) => void scheduled.set(name, at),
    cancel: (name: string) => void scheduled.delete(name),
    stop: () => undefined,
  };
  const every = Config.parse({}).timeouts.idleCheckSeconds * 1000;
  const before = Date.now();
  check.start(jobs);
  const at = scheduled.get("idle-check");
  assert.ok(at !== undefined && at >= before + every && at <= Date.now() + every, "the first pass is one idle-check interval away");
  await handlers.get("idle-check")!();
  assert.ok(scheduled.has("idle-check"), "a pass that ends schedules the next one");
  assert.deepEqual(lines, [], "nothing is paused: the machine was only just seen");
  check.stop();
  assert.ok(!scheduled.has("idle-check"), "stop cancels the pass");
  await handlers.get("idle-check")!();
  assert.ok(!scheduled.has("idle-check"), "a pass that runs after stop schedules nothing");
});
