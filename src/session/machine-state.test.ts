import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { Config } from "../config.ts";
import { seal } from "../credentials/vault.ts";
import { memoryBuildLock } from "../sandbox/provision.ts";
import type { SandboxRecord } from "../sandbox/record.ts";
import { SandboxGoneError, type SandboxAdapter } from "../ports.ts";
import { addAgentSession, createDeviceMachine, createMachine, destroyMachine, getMachine, listSandboxMachines, putConnection, setMachineRunning, ConflictError, listMachines } from "../storage/store.ts";
import { machineView } from "../storage/entities.ts";
import { tempDb } from "../test-db.ts";
import { deleteMachine, pauseMachine, resumeMachine, syncMachineStates, type SessionDeps } from "./interactive.ts";

const KEY = randomBytes(32);
const SANDBOX: SandboxRecord = { provider: "e2b", cpu: 2, memory_gib: 4, timeout_minutes: 10, image: null, connection: null };

/** A provider fake: sandboxes with a state, which suspend, resume and list act on. `gone` ids fail resume as the provider's not-found does. */
function providerFake() {
  const calls: string[] = [];
  const states = new Map<string, "running" | "paused">();
  const gone = new Set<string>();
  let created = 0;
  let listFails = false;
  let destroyFails = false;
  const adapter = {
    imageTag: "agentbase-test",
    async ensureImage() {},
    async create(_spec: unknown, tag: string) {
      created += 1;
      const id = `new-${created}`;
      states.set(id, "running");
      calls.push(`create:${tag}`);
      return id;
    },
    async suspend(id: string) {
      calls.push(`suspend:${id}`);
      states.set(id, "paused");
    },
    async destroy(id: string) {
      calls.push(`destroy:${id}`);
      if (destroyFails) throw new Error("provider refused the destroy");
      states.delete(id);
    },
    async resume(id: string) {
      calls.push(`resume:${id}`);
      if (gone.has(id) || !states.has(id)) throw new SandboxGoneError(`sandbox ${id} is gone`);
      states.set(id, "running");
    },
    async list() {
      calls.push("list");
      if (listFails) throw new Error("provider unreachable");
      return [...states].map(([id, state]) => ({ id, tag: "", state }));
    },
    async run(_id: string, _command: string) {
      return "";
    },
  };
  return {
    calls, states, gone, adapter: adapter as unknown as SandboxAdapter,
    failListing: () => { listFails = true; },
    failDestroy: () => { destroyFails = true; },
  };
}

function setup(t: { after: (fn: () => void) => void }) {
  const db = tempDb();
  t.after(db.close);
  const { user } = db;
  createMachine(db, user, "dev", SANDBOX);
  putConnection(db, user, "e2b", "default", seal(KEY, "e2b-test-key"));
  const fake = providerFake();
  const deps: SessionDeps = {
    secret: KEY,
    tools: { env: Config.parse({}).connectors, router: null, composio: Config.parse({}).composio },
    sandbox: () => fake.adapter,
    defaultAgent: "claude-code",
    buildLock: memoryBuildLock(),
  };
  return { db, user, deps, fake };
}

/** A machine with a sandbox that runs, as a session start would leave it. */
function runningDev(db: ReturnType<typeof tempDb>, user: string, fake: ReturnType<typeof providerFake>) {
  fake.states.set("sbx-1", "running");
  setMachineRunning(db, user, "dev", "sbx-1");
}

test("pause suspends the machine's own sandbox and records it paused, keeping the sandbox id", async (t) => {
  const { db, user, deps, fake } = setup(t);
  runningDev(db, user, fake);

  await pauseMachine(db, deps, user, "dev");

  assert.deepEqual(fake.calls, ["suspend:sbx-1"]);
  const after = getMachine(db, user, "dev");
  assert.equal(after.state, "paused");
  assert.equal(after.provider_sandbox_id, "sbx-1");
  assert.equal(machineView(after).state, "paused");
});

test("pause of a paused machine does nothing", async (t) => {
  const { db, user, deps, fake } = setup(t);
  runningDev(db, user, fake);
  await pauseMachine(db, deps, user, "dev");
  fake.calls.length = 0;

  await pauseMachine(db, deps, user, "dev");

  assert.deepEqual(fake.calls, []);
});

test("pause is refused while a turn runs in one of the machine's sessions", async (t) => {
  const { db, user, deps, fake } = setup(t);
  runningDev(db, user, fake);
  const session = randomUUID();
  addAgentSession(db, user, getMachine(db, user, "dev").id, session, "claude-code", null);
  db.query("INSERT INTO turns (id, user_id, session, prompt, state) VALUES (?, ?, ?, ?, ?)", [randomUUID(), user, session, "hi", "running"]);

  await assert.rejects(pauseMachine(db, deps, user, "dev"), ConflictError);
  assert.deepEqual(fake.calls, [], "the sandbox is not touched");
  assert.equal(getMachine(db, user, "dev").state, "running");
});

test("resume starts the same paused sandbox and records it running", async (t) => {
  const { db, user, deps, fake } = setup(t);
  runningDev(db, user, fake);
  await pauseMachine(db, deps, user, "dev");
  fake.calls.length = 0;

  await resumeMachine(db, deps, user, "dev");

  assert.deepEqual(fake.calls, ["resume:sbx-1"]);
  const after = getMachine(db, user, "dev");
  assert.equal(after.state, "running");
  assert.equal(after.provider_sandbox_id, "sbx-1");
});

test("resume of a sandbox the provider no longer has creates a new one", async (t) => {
  const { db, user, deps, fake } = setup(t);
  runningDev(db, user, fake);
  await pauseMachine(db, deps, user, "dev");
  fake.gone.add("sbx-1");

  await resumeMachine(db, deps, user, "dev");

  assert.equal(fake.calls.at(-1), `create:${getMachine(db, user, "dev").id}`);
  const after = getMachine(db, user, "dev");
  assert.equal(after.state, "running");
  assert.notEqual(after.provider_sandbox_id, "sbx-1");
});

test("sync marks a running machine paused when the provider paused it (E2B pauses on timeout)", async (t) => {
  const { db, user, deps, fake } = setup(t);
  runningDev(db, user, fake);
  fake.states.set("sbx-1", "paused");

  await syncMachineStates(db, deps, user, 1_000_000);

  assert.equal(getMachine(db, user, "dev").state, "paused");
});

test("sync marks a paused machine running when the provider runs it again", async (t) => {
  const { db, user, deps, fake } = setup(t);
  runningDev(db, user, fake);
  await pauseMachine(db, deps, user, "dev");
  fake.states.set("sbx-1", "running");

  await syncMachineStates(db, deps, user, 1_000_000);

  assert.equal(getMachine(db, user, "dev").state, "running");
});

test("delete destroys the sandbox at the provider, then the machine is gone", async (t) => {
  const { db, user, deps, fake } = setup(t);
  runningDev(db, user, fake);

  await deleteMachine(db, deps, user, "dev");

  assert.deepEqual(fake.calls, ["destroy:sbx-1"]);
  assert.equal(fake.states.has("sbx-1"), false, "the provider no longer runs the sandbox");
  assert.deepEqual(listMachines(db, user), []);
});

test("a delete the provider refuses keeps the machine live, so it can be deleted again", async (t) => {
  const { db, user, deps, fake } = setup(t);
  runningDev(db, user, fake);
  fake.failDestroy();

  await assert.rejects(deleteMachine(db, deps, user, "dev"), /provider refused/);

  assert.equal(getMachine(db, user, "dev").state, "running");
  assert.equal(getMachine(db, user, "dev").provider_sandbox_id, "sbx-1");
  assert.equal(fake.states.has("sbx-1"), true, "the sandbox still runs, and the machine still points at it");
});

test("delete of a machine that never had a sandbox asks the provider nothing", async (t) => {
  const { db, user, deps, fake } = setup(t);

  await deleteMachine(db, deps, user, "dev");

  assert.deepEqual(fake.calls, []);
  assert.deepEqual(listMachines(db, user), []);
});

test("sync revives a destroyed machine whose provider sandbox still runs", async (t) => {
  const { db, user, deps, fake } = setup(t);
  runningDev(db, user, fake);
  destroyMachine(db, user, "dev");

  await syncMachineStates(db, deps, user, 1_000_000);

  assert.equal(listSandboxMachines(db, user)[0]?.state, "running");
});

test("sync leaves a destroyed machine destroyed when its sandbox is gone or its name is taken", async (t) => {
  const { db, user, deps, fake } = setup(t);
  runningDev(db, user, fake);
  destroyMachine(db, user, "dev");
  fake.states.delete("sbx-1");
  await syncMachineStates(db, deps, user, 1_000_000);
  assert.equal(listSandboxMachines(db, user)[0]?.state, "destroyed", "no sandbox at the provider: stays destroyed");

  fake.states.set("sbx-1", "running");
  createMachine(db, user, "dev", SANDBOX);
  await syncMachineStates(db, deps, user, 2_000_000);
  const live = listMachines(db, user).filter((m) => m.name === "dev");
  assert.equal(live.length, 1);
  assert.equal(live[0]?.provider_sandbox_id, null, "the live machine keeps its name and no sandbox is taken over");
  assert.equal(listSandboxMachines(db, user).find((m) => m.provider_sandbox_id === "sbx-1")?.state, "destroyed", "the destroyed row stays destroyed");
});

test("sync leaves the recorded state when the provider cannot be reached", async (t) => {
  const { db, user, deps, fake } = setup(t);
  runningDev(db, user, fake);
  fake.states.set("sbx-1", "paused");
  fake.failListing();

  await syncMachineStates(db, deps, user, 1_000_000);

  assert.equal(getMachine(db, user, "dev").state, "running");
});

test("sync asks the provider at most once per window per user", async (t) => {
  const { db, user, deps, fake } = setup(t);
  runningDev(db, user, fake);
  await syncMachineStates(db, deps, user, 2_000_000);
  fake.states.set("sbx-1", "paused");

  await syncMachineStates(db, deps, user, 2_000_000 + 1_000);
  assert.equal(getMachine(db, user, "dev").state, "running", "inside the window, nothing is asked");

  await syncMachineStates(db, deps, user, 2_000_000 + 60_000);
  assert.equal(getMachine(db, user, "dev").state, "paused", "after the window, the provider is asked again");
});

test("a device has no sandbox: pause and resume are refused", async (t) => {
  const { db, user, deps } = setup(t);
  createDeviceMachine(db, user, "laptop", "hash-of-token");
  assert.ok(listMachines(db, user).some((m) => m.name === "laptop"));

  await assert.rejects(pauseMachine(db, deps, user, "laptop"), ConflictError);
  await assert.rejects(resumeMachine(db, deps, user, "laptop"), ConflictError);
});
