// Turns against a scripted runner. The runner stands in for the provider: its processes print what the test scripts, and a test can
// hold one open, time its polls out, or make the sandbox gone. Everything else (the store, the pump, the stream) is the real code.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test, type TestContext } from "node:test";
import { open, seal } from "../credentials/vault.ts";
import { Config } from "../config.ts";
import { fakeSandbox } from "../session/fake-sandbox.ts";
import { memoryBuildLock } from "../sandbox/provision.ts";
import { SandboxRecordSchema } from "../sandbox/record.ts";
import { ProviderTimeoutError } from "../sandbox/adapter.ts";
import { SandboxGoneError } from "../ports.ts";
import { addTurn, ConflictError, connectSubscription, setTurnStarted, turnById, createDeviceMachine, createMachine, getMachine, markPaired, NotFoundError, setMachineRunning, subscriptionSealed } from "../storage/store.ts";
import { tempDb } from "../test-db.ts";
import { machineView } from "../storage/entities.ts";
import { createAgent, ModelRefusedError } from "./turns.ts";
import { claudeCode } from "../agents/claude-code/index.ts";
import { loginFor, writeBack } from "../agents/login.ts";
import { type Runner } from "./runner.ts";
import { type StoredEvent } from "./events.ts";

const SECRET = Buffer.alloc(32, 7);
const CREDS = JSON.stringify({ claudeAiOauth: { accessToken: "sk-ant-oat01-x", refreshToken: "sk-ant-ort01-y", expiresAt: Date.now() + 3_600_000 } });
/** Short waits, so the tests run fast; the defaults are in config.ts. */
const TIMING = { pollMs: 1, pollMaxMs: 4, pollGrowth: 2, providerRetries: 2, streamMs: 1, approvalSeconds: 2, approvalGraceSeconds: 10 };

// --- Claude Code output, one line per call ---
const line = (value: unknown) => `${JSON.stringify(value)}\n`;
const INIT = line({ type: "system", subtype: "init", session_id: "s" });
const text = (t: string) => line({ type: "assistant", message: { content: [{ type: "text", text: t }] } });
const RESULT = line({ type: "result", subtype: "success", is_error: false, stop_reason: "end_turn", result: "" });

/** A runner whose processes print what the test scripts. `next` queues the output of the next process; a live one runs until `finish`. */
function scriptedRunner() {
  const queued: { output: string; live: boolean }[] = [];
  /** What the read-back of the login (a `cat` of its file) prints, and whether the sandbox fails that read. */
  const reads = { back: "", fails: false, ade: "" };
  const proc = { output: "", alive: false };
  /** The turn's approval mailbox: what the hook appended. A poll of a `.req.jsonl` path reads this, not the log. */
  let mailbox = "";
  const fake = {
    started: [] as { command: string; key: string }[],
    placed: [] as string[],
    killed: [] as string[],
    timeouts: 0,
    gone: false,
    /** What the sandbox's read of the ADE agents' logins prints (src/ades/logins.ts). */
    set adeRead(value: string) {
      reads.ade = value;
    },
    get readBack(): string {
      return reads.back;
    },
    set readBack(value: string) {
      reads.back = value;
    },
    set readFails(value: boolean) {
      reads.fails = value;
    },
    next(output: string, live = false) {
      queued.push({ output, live });
    },
    request(line: string) {
      mailbox += line;
    },
    append(more: string) {
      proc.output += more;
    },
    finish() {
      proc.alive = false;
    },
    runner: {
      ensure: async () => {
        if (fake.gone) throw new SandboxGoneError("the sandbox is gone");
        return "sbx-1";
      },
      run: async (_sandbox: string, command: string) => {
        fake.placed.push(command);
        if (command.startsWith("printf 'agentbase-ade-login ")) return reads.ade;
        if (command.startsWith("cat ")) {
          if (reads.fails) throw new Error("the sandbox did not answer");
          return reads.back;
        }
        return "";
      },
      start: async (_sandbox: string, command: string, key: string) => {
        fake.started.push({ command, key });
        const next = queued.shift() ?? { output: "", live: false };
        proc.output = next.output;
        proc.alive = next.live;
        return { pid: "42", logPath: `/tmp/agentbase/${key}.log` };
      },
      poll: async (_sandbox: string, _pid: string, _path: string, offset: number) => {
        if (fake.timeouts > 0) {
          fake.timeouts -= 1;
          throw new ProviderTimeoutError("the sandbox provider did not answer");
        }
        if (_path.endsWith(".req.jsonl")) return { alive: proc.alive, chunk: Buffer.from(mailbox).subarray(offset) };
        return { alive: proc.alive, chunk: Buffer.from(proc.output).subarray(offset) };
      },
      kill: async (_sandbox: string, pid: string) => {
        fake.killed.push(pid);
        proc.alive = false;
      },
    } satisfies Runner,
  };
  return fake;
}

function setup(t: TestContext) {
  const db = tempDb();
  t.after(() => db.close());
  createMachine(db, db.user, "dev", SandboxRecordSchema.parse({ provider: "e2b" }));
  connectSubscription(db, db.user, "anthropic", seal(SECRET, CREDS), new Date(Date.now() + 86_400_000));
  const fake = scriptedRunner();
  // The connector settings are the parsed config's, as the server passes them: their defaults are part of the config, not of the test.
  const deps = { secret: SECRET, tools: { env: Config.parse({}).connectors, router: null, composio: Config.parse({}).composio }, sandbox: () => fakeSandbox().adapter, defaultAgent: "claude-code", buildLock: memoryBuildLock() };
  const agent = createAgent({ db, session: deps, timing: TIMING, runnerFor: () => fake.runner });
  const session = agent.create(db.user, "dev", {}).id;
  return { db, agent, fake, user: db.user, session };
}

/** The events a stream sends before `closed` says stop. With `() => false`, that is the events until the session's turn ends. */
async function collect(stream: AsyncIterable<StoredEvent>): Promise<StoredEvent[]> {
  const out: StoredEvent[] = [];
  for await (const event of stream) out.push(event);
  return out;
}
/** The events without their ids: what a test compares. */
const shape = (events: StoredEvent[]) => events.map(({ id: _id, ...rest }) => rest);
const until = async (condition: () => boolean) => {
  for (let i = 0; i < 2000 && !condition(); i += 1) await new Promise((resolve) => setTimeout(resolve, 1));
  assert.ok(condition(), "the condition was never met");
};

test("a turn streams its text and a tool call, and ends; its command runs Claude headless on the prompt file", async (t) => {
  const { agent, fake, user, session } = setup(t);
  fake.next(INIT + text("Hi") + line({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: "a" } }] } })
    + line({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "contents" }] } }) + text("Done") + RESULT);

  const { turn, state } = agent.startTurn(user, session, "hello");
  assert.equal(state, "running");
  const events = await collect(agent.events(user, session, 0, () => false));

  assert.deepEqual(shape(events), [
    { kind: "status", status: "started" },
    { kind: "text", text: "Hi" },
    { kind: "tool_start", tool_id: "t1", name: "Read", tool_kind: "read", input: { file_path: "a" } },
    { kind: "tool_end", tool_id: "t1", status: "completed", output: "contents" },
    { kind: "text", text: "Done" },
    { kind: "turn_end", reason: "end_turn" },
  ]);
  const [command] = fake.started;
  assert.match(command!.command, /claude -p --output-format stream-json --verbose/);
  assert.match(command!.command, new RegExp(`--session-id '${session}'`));
  assert.match(command!.command, new RegExp(`< "\\$AGENT_CONFIG_DIR"/prompt-${turn}\\.txt$`));
  assert.ok(fake.placed.some((c) => c.includes(`prompt-${turn}.txt`)), "the prompt is written to its file, not put on the command line");
  assert.ok(!command!.command.includes("hello"), "the prompt is not on the command line");
});

test("after every turn, the login the sandbox refreshed replaces the stored one; the same token again changes nothing", async (t) => {
  const { agent, fake, user, session, db } = setup(t);
  const refreshed = JSON.stringify({ claudeAiOauth: { accessToken: "sk-ant-oat01-refreshed", refreshToken: "sk-ant-ort01-y", expiresAt: Date.now() + 3_600_000 } });
  fake.readBack = refreshed;

  fake.next(INIT + text("Hi") + RESULT);
  agent.startTurn(user, session, "one");
  await collect(agent.events(user, session, 0, () => false));
  const stored = subscriptionSealed(db, user, "anthropic");
  assert.ok(stored);
  assert.equal(open(SECRET, stored).toString(), refreshed, "the refreshed login is stored, sealed");

  fake.next(INIT + text("Again") + RESULT);
  agent.startTurn(user, session, "two");
  await collect(agent.events(user, session, 0, () => false));
  assert.ok(subscriptionSealed(db, user, "anthropic")!.equals(stored), "a token already stored is not written again");
});

test("a read-back is stored only over the login the run started from: a login connected since then is not overwritten", (t) => {
  const { db, user } = setup(t);
  const started = loginFor(db, SECRET, user, claudeCode);
  assert.ok(started);
  const connected = JSON.stringify({ claudeAiOauth: { accessToken: "sk-ant-oat01-reconnected", refreshToken: "sk-ant-ort01-z", expiresAt: Date.now() + 3_600_000 } });
  connectSubscription(db, user, "anthropic", seal(SECRET, connected), new Date(Date.now() + 86_400_000));
  const refreshed = JSON.stringify({ claudeAiOauth: { accessToken: "sk-ant-oat01-refreshed", refreshToken: "sk-ant-ort01-y", expiresAt: Date.now() + 3_600_000 } });

  assert.equal(writeBack(db, SECRET, started, user, claudeCode, refreshed), false);
  assert.equal(open(SECRET, subscriptionSealed(db, user, "anthropic")!).toString(), connected);
});

test("a failed read-back does not fail the turn, and the stored login stays as it was", async (t) => {
  const { agent, fake, user, session, db } = setup(t);
  fake.readFails = true;
  fake.next(INIT + text("Hi") + RESULT);
  agent.startTurn(user, session, "one");
  const events = await collect(agent.events(user, session, 0, () => false));
  assert.deepEqual(shape(events).at(-1), { kind: "turn_end", reason: "end_turn" });
  assert.equal(open(SECRET, subscriptionSealed(db, user, "anthropic")!).toString(), CREDS);
});

test("session/set_model: the next turn runs the model chosen; a turn already running keeps its model; an id the agent does not run is refused", async (t) => {
  const { agent, fake, user, session } = setup(t);
  fake.next(INIT + text("one"), true);
  agent.startTurn(user, session, "first");
  await until(() => fake.started.length === 1);

  agent.setModel(user, session, "claude-haiku-5-5");
  assert.throws(() => agent.setModel(user, session, "gpt-6.1-terra"), ModelRefusedError);
  fake.append(RESULT);
  fake.finish();
  await collect(agent.events(user, session, 0, () => false));
  assert.ok(fake.started[0]!.command.includes("claude-opus-5-5") && !fake.started[0]!.command.includes("claude-haiku-5-5"), "the running turn keeps the model it started on");

  fake.next(INIT + text("two") + RESULT);
  agent.startTurn(user, session, "second");
  await collect(agent.events(user, session, 0, () => false));
  assert.ok(fake.started[1]!.command.includes("claude-haiku-5-5") && !fake.started[1]!.command.includes("claude-opus-5-5"), "the next turn runs the model chosen");
});

test("a session with uncommitted changes uploads their patch and applies it to the working directory before the turn", async (t) => {
  const { agent, fake, user } = setup(t);
  const session = agent.create(user, "dev", { bundle: { base_sha: "a".repeat(40), bytes: new Uint8Array([1, 2, 3]) }, patch: new TextEncoder().encode("diff --git a/x b/x\n") }).id;
  fake.next(INIT + text("done") + RESULT);
  agent.startTurn(user, session, "go");
  await collect(agent.events(user, session, 0, () => false));

  assert.ok(fake.placed.some((c) => c.includes("work.patch")), "the patch is uploaded into the session");
  const placed = fake.placed.find((c) => c.includes("apply --binary"));
  assert.ok(placed, "the patch is applied to the working directory");
  assert.ok(placed.indexOf("apply --binary") > placed.indexOf("git clone"), "the patch is applied after the working directory is made from the bundle");
  assert.ok(fake.placed.every((c) => !c.includes("apply --binary") || c.includes("patch.applied")), "applying is guarded by a marker, so a later turn applies nothing twice");
});

test("a session from a bundle uploads it once, then clones it at the bundled commit before the turn", async (t) => {
  const { agent, fake, user } = setup(t);
  const sha = "a".repeat(40);
  const bundled = agent.create(user, "dev", { bundle: { base_sha: sha, bytes: Buffer.from("bundle bytes") } }).id;
  fake.next(INIT + text("Hi") + RESULT);

  agent.startTurn(user, bundled, "hello");
  await collect(agent.events(user, bundled, 0, () => false));

  const upload = fake.placed.filter((c) => c.includes("repo.bundle.b64"));
  assert.ok(upload.length >= 2, "the bundle goes up in commands of its own");
  assert.ok(fake.placed.some((c) => c.includes(`test -f`) && c.includes("repo.bundle")), "the sandbox is asked whether it has the bundle");
  assert.ok(fake.placed.some((c) => c.includes(`git clone --quiet --no-checkout`) && c.includes(`checkout --quiet -b agentbase/${bundled} '${sha}'`)), "the session clones and checks out the bundled commit");
  assert.ok(!fake.placed.some((c) => c.includes("git clone --quiet 'https")), "no origin clone for a bundle session");
});

test("a second turn resumes the same Claude conversation", async (t) => {
  const { agent, fake, user, session } = setup(t);
  fake.next(INIT + RESULT);
  agent.startTurn(user, session, "one");
  await collect(agent.events(user, session, 0, () => false));
  fake.next(INIT + RESULT);
  agent.startTurn(user, session, "two");
  await collect(agent.events(user, session, 0, () => false));

  const [first, second] = fake.started;
  assert.match(first!.command, new RegExp(`--session-id '${session}'`));
  assert.match(second!.command, new RegExp(`--resume '${session}'`));
  assert.doesNotMatch(second!.command, /--session-id/);
});

test("a second turn while one runs is a conflict; the next turn can start once it has ended", async (t) => {
  const { agent, fake, user, session } = setup(t);
  fake.next(INIT + text("first"), true);
  agent.startTurn(user, session, "one");
  await until(() => fake.started.length === 1);
  assert.throws(() => agent.startTurn(user, session, "two"), ConflictError);

  fake.append(RESULT);
  fake.finish();
  await collect(agent.events(user, session, 0, () => false));
  fake.next(INIT + RESULT);
  assert.equal(agent.startTurn(user, session, "three").state, "running");
  await collect(agent.events(user, session, 0, () => false));
});

test("a stream that was cut off resumes after its last id: no gap, no repeat", async (t) => {
  const { agent, fake, user, session } = setup(t);
  fake.next(INIT + text("a") + text("b") + text("c") + text("d") + RESULT);
  agent.startTurn(user, session, "go");
  const all = await collect(agent.events(user, session, 0, () => false));
  const cut = all[2]!.id;

  const rest = await collect(agent.events(user, session, cut, () => false));
  assert.deepEqual(shape(rest), shape(all.slice(3)));
  assert.deepEqual(rest.map((e) => e.id), all.slice(3).map((e) => e.id));
});

test("a provider timeout does not stop the turn: the stream says so, and the turn completes", async (t) => {
  const { agent, fake, user, session } = setup(t);
  fake.timeouts = 3;
  fake.next(INIT + text("still here") + RESULT);
  agent.startTurn(user, session, "go");
  const events = await collect(agent.events(user, session, 0, () => false));

  // The retries are noted before the first line is read, so the status comes before the start.
  assert.deepEqual(events.map((e) => (e.kind === "status" ? e.status : e.kind)), ["provider_unreachable", "provider_back", "started", "text", "turn_end"]);
  assert.equal(events.at(-1)!.kind, "turn_end");
});

test("a log line cut in two is stored once it is whole", async (t) => {
  const { agent, fake, user, session } = setup(t);
  const full = text("hello");
  fake.next(INIT + full.slice(0, 20), true);
  agent.startTurn(user, session, "go");
  await until(() => fake.started.length === 1);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(shape(await collect(agent.events(user, session, 0, () => true))), [{ kind: "status", status: "started" }]);

  fake.append(full.slice(20) + RESULT);
  fake.finish();
  assert.deepEqual(shape(await collect(agent.events(user, session, 0, () => false))).slice(1), [
    { kind: "text", text: "hello" },
    { kind: "turn_end", reason: "end_turn" },
  ]);
});

test("cancel kills the process, ends the turn as cancelled, and stores nothing after it", async (t) => {
  const { agent, fake, user, session } = setup(t);
  fake.next(INIT + text("working"), true);
  agent.startTurn(user, session, "go");
  await until(() => fake.started.length === 1);
  await new Promise((resolve) => setTimeout(resolve, 20));

  await agent.cancel(user, session);
  fake.append(text("too late") + RESULT);
  const events = await collect(agent.events(user, session, 0, () => false));

  assert.deepEqual(fake.killed, ["42"]);
  assert.deepEqual(shape(events).at(-1), { kind: "turn_end", reason: "cancelled" });
  assert.ok(!events.some((e) => e.kind === "text" && e.text === "too late"));
});

test("a process that ends without a result fails the turn with one error; the next turn can run", async (t) => {
  const { agent, fake, user, session } = setup(t);
  fake.next(INIT + text("partial"));
  agent.startTurn(user, session, "go");
  const events = await collect(agent.events(user, session, 0, () => false));
  assert.deepEqual(shape(events).slice(-1), [{ kind: "error", code: "exited", message: "the turn's process ended without a result" }]);

  fake.next(INIT + RESULT);
  assert.equal(agent.startTurn(user, session, "again").state, "running");
  await collect(agent.events(user, session, 0, () => false));
});

test("a failed login is one error event with the code and text Claude gave, not one per line", async (t) => {
  const { agent, fake, user, session } = setup(t);
  fake.next(INIT
    + line({ type: "assistant", error: "authentication_failed", api_error: "no_credential", message: { content: [{ type: "text", text: "Not logged in" }] } })
    + line({ type: "result", subtype: "success", is_error: true, api_error: "no_credential", result: "Not logged in" }));
  agent.startTurn(user, session, "go");
  const events = await collect(agent.events(user, session, 0, () => false));
  assert.deepEqual(shape(events).filter((e) => e.kind === "error"), [{ kind: "error", code: "no_credential", message: "Not logged in" }]);
  assert.equal(events.length, 2, "the status and the one error, nothing else");
});

test("a sandbox the provider has removed fails the turn, and the machine forgets the sandbox", async (t) => {
  const { agent, fake, user, session, db } = setup(t);
  fake.gone = true;
  agent.startTurn(user, session, "go");
  const events = await collect(agent.events(user, session, 0, () => false));
  assert.equal(events.at(-1)!.kind, "error");
  assert.equal((events.at(-1) as { code: string }).code, "sandbox_gone");
  assert.equal(getMachine(db, user, "dev").provider_sandbox_id, null);
});

test("ending a session cancels its turn, and it takes no more", async (t) => {
  const { agent, fake, user, session } = setup(t);
  fake.next(INIT + text("busy"), true);
  agent.startTurn(user, session, "go");
  await until(() => fake.started.length === 1);
  await agent.end(user, session);

  assert.deepEqual(shape(await collect(agent.events(user, session, 0, () => false))).at(-1), { kind: "turn_end", reason: "cancelled" });
  assert.throws(() => agent.startTurn(user, session, "more"), ConflictError);
});

// --- Approvals: the hook's requests come through the mailbox, and the client's answer goes back into the sandbox ---

const REQUEST = "0123456789abcdef";
const BASH_CALL = line({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }] } });

test("a tool call the hook holds is an approval request; its answer is written into the sandbox, then renamed into place", async (t) => {
  const { agent, fake, user, session } = setup(t);
  fake.next(INIT + BASH_CALL, true);
  agent.startTurn(user, session, "go");
  await until(() => fake.started.length === 1);
  const seen: StoredEvent[] = [];
  const reading = (async () => {
    for await (const event of agent.events(user, session, 0, () => false)) seen.push(event);
  })();
  fake.request(JSON.stringify({ id: REQUEST, tool: "Bash", input: { command: "ls" }, deadline: Math.floor(Date.now() / 1000) + 600 }) + "\n");
  await until(() => seen.some((e) => e.kind === "approval_request"));

  await agent.answer(user, session, REQUEST, "allow");
  fake.append(RESULT);
  fake.finish();
  await reading;

  assert.deepEqual(shape(seen).filter((e) => e.kind === "approval_request"), [
    { kind: "approval_request", request: REQUEST, tool: "Bash", tool_kind: "execute", input: { command: "ls" } },
  ]);
  const [answer] = fake.placed.filter((c) => c.includes(`${REQUEST}.ans.json.tmp`));
  assert.match(answer!, new RegExp(`mv '/tmp/agentbase/approvals/${REQUEST}\\.ans\\.json\\.tmp' '/tmp/agentbase/approvals/${REQUEST}\\.ans\\.json'$`));
  assert.ok(answer!.includes(Buffer.from(JSON.stringify({ decision: "allow" })).toString("base64")), "the body is the decision");
});

test("a session that asks places the hook and its mailbox, and its launch carries the hook and the ask mode", async (t) => {
  const { agent, fake, user, session } = setup(t);
  fake.next(INIT + RESULT);
  agent.startTurn(user, session, "go");
  await collect(agent.events(user, session, 0, () => false));

  const [command] = fake.started;
  assert.ok(fake.placed.some((c) => c.includes("approval-hook.sh")), "the hook is placed in the sandbox");
  assert.match(command!.command, /--permission-mode default/);
  assert.match(command!.command, /PreToolUse/);
  assert.match(command!.command, /\|\| exit 2/);
});

test("a session with policy all has no hook and no mailbox: its launch runs in bypass mode", async (t) => {
  const { agent, fake, user } = setup(t);
  const bypass = agent.create(user, "dev", { policy: "all" }).id;
  fake.next(INIT + RESULT);
  agent.startTurn(user, bypass, "go");
  await collect(agent.events(user, bypass, 0, () => false));

  const [command] = fake.started;
  assert.match(command!.command, /--permission-mode bypassPermissions/);
  assert.doesNotMatch(command!.command, /PreToolUse/);
  assert.ok(!fake.placed.some((c) => c.includes("approval-hook.sh")));
});

test("an answer for a request this turn did not store is not found; with no turn running it is a conflict", async (t) => {
  const { agent, fake, user, session } = setup(t);
  await assert.rejects(agent.answer(user, session, REQUEST, "allow"), ConflictError);

  fake.next(INIT, true);
  agent.startTurn(user, session, "go");
  await until(() => fake.started.length === 1);
  await assert.rejects(agent.answer(user, session, "fedcba9876543210", "allow"), NotFoundError);
  await agent.cancel(user, session);
});

test("--permissions all is refused on a device, with its text; ask and edits are accepted there", (t) => {
  const { db, agent, user } = setup(t);
  createDeviceMachine(db, user, "laptop", "hash");
  assert.throws(
    () => agent.create(user, "laptop", { policy: "all" }),
    (err: unknown) => err instanceof ConflictError && err.message === "--permissions all is refused on a device: a device is not isolated. Use --permissions ask or edits.",
  );
  assert.equal(typeof agent.create(user, "laptop", { policy: "edits" }).id, "string");
});

test("a machine is running while its sandbox runs, paused otherwise; a device is its own kind", (t) => {
  const { db, user } = setup(t);
  assert.equal(machineView(getMachine(db, user, "dev")).state, "paused");
  setMachineRunning(db, user, "dev", "sbx-1");
  assert.equal(machineView(getMachine(db, user, "dev")).state, "running");
  assert.equal(machineView(getMachine(db, user, "dev")).kind, "sandbox");
  const laptop = createDeviceMachine(db, user, "laptop", "hash");
  assert.equal(machineView(laptop).kind, "device");
});

test("a turn a restart left running goes on at boot: resume starts its pump, and it ends with no stream open", async (t) => {
  const { db, agent, fake, user, session } = setup(t);
  // The store as a restart leaves it: a running turn whose process started, and no pump in this process.
  const turn = crypto.randomUUID();
  addTurn(db, user, session, turn, "go");
  fake.next(INIT + text("before") + RESULT);
  setTurnStarted(db, user, turn, { sandbox: "sbx-1", ...(await fake.runner.start("sbx-1", "claude", turn)) });

  agent.resume();
  await until(() => turnById(db, user, turn).state === "done");
  assert.equal(fake.started.length, 1, "the process is followed, not started again");
  assert.deepEqual((await collect(agent.events(user, session, 0, () => false))).map((e) => (e.kind === "status" ? e.status : e.kind)), ["started", "text", "turn_end"]);
});

test("on a machine paired with an ADE, a login the ADE's agent refreshed is stored before the turn's copy, and the turn's refresh goes back to the ADE", async (t) => {
  const { agent, fake, user, session, db } = setup(t);
  markPaired(db, user, "dev", "t3");
  const placedHash = createHash("sha256").update(CREDS, "utf8").digest("hex");
  const byAde = JSON.stringify({ claudeAiOauth: { accessToken: "sk-ant-oat01-by-t3", refreshToken: "sk-ant-ort01-t3", expiresAt: Date.now() + 3_600_000 } });
  const b64 = (s: string) => Buffer.from(s).toString("base64");
  // T3's claude refreshed the login agentbase placed in its home
  fake.adeRead = `agentbase-ade-login claude-code -${b64(byAde)} -${b64(placedHash)}\n`;

  fake.next(INIT + text("Hi") + RESULT);
  agent.startTurn(user, session, "one");
  await collect(agent.events(user, session, 0, () => false));
  const sessionPlacement = fake.placed.find((c) => c.includes(".agentbase/sessions/") && c.includes(".credentials.json"))!;
  assert.ok(sessionPlacement.includes(Buffer.from(byAde).toString("base64")), "the turn runs on the login T3 refreshed");
  assert.ok(fake.placed.filter((c) => c.startsWith("printf 'agentbase-ade-login ")).length >= 2, "the logins are synced before and after the turn");
});
