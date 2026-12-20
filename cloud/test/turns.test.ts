// P4.1: turns, events and git credentials. The sandbox is replaced by an in-memory fake that keeps each turn's log as a file, so these tests
// show what the Worker and the pump ask of E2B and what they store. Each pump tick runs with runDurableObjectAlarm, never on a timer.
// P4.2: the idle check (the idle tests are at the end of this file). The fake also reports the probe's output and records each pause.
import { SELF, env, fetchMock, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { userObject } from "../src/access";
import { loadSettings, vaultKeyring } from "../src/settings";
import { sealColumn } from "../src/vault";
import { gitScript, type GitBinding } from "../src/git";
import { planTick } from "../src/turns";
import { ACTIVITY_SCRIPT, assess, parseTerminals } from "../src/idle";
import { createNormalizer } from "../../src/agents/claude-code/stream.ts";

// The fake sandbox. Each turn's log is a file the fake keeps; `tail` reads it from an offset, as the pump does.
const fake = vi.hoisted(() => {
  const files = new Map<string, string>();
  const commands: string[] = [];
  const state = {
    failNext: 0,
    failPauses: 0,
    gone: false,
    probe: "",
    seq: 0,
    pauses: [] as string[],
    sandboxes: new Map<string, "running" | "paused">(),
  };
  const driver = {
    timeout: { min: 1, max: 1440 },
    async create() {
      const id = `sbx_${++state.seq}`;
      state.sandboxes.set(id, "running");
      return id;
    },
    async pause(_key: string, id: string) {
      if (state.failPauses > 0) {
        state.failPauses -= 1;
        throw new Error("provider timed out");
      }
      state.pauses.push(id);
      state.sandboxes.set(id, "paused");
    },
    async resume(_key: string, id: string) {
      state.sandboxes.set(id, "running");
    },
    async destroy(_key: string, id: string) {
      state.sandboxes.delete(id);
    },
    async list() {
      return [...state.sandboxes].map(([id, s]) => ({ id, state: s, metadata: {} }));
    },
    async run(_key: string, _id: string, command: string) {
      commands.push(command);
      if (command === ACTIVITY_SCRIPT) return state.probe;
      const tail = /^tail -c \+(\d+) "([^"]+)"/.exec(command);
      if (!tail) return "";
      if (state.gone) throw Object.assign(new Error("sandbox not found"), { name: "NotFoundError" });
      if (state.failNext > 0) {
        state.failNext -= 1;
        throw new Error("provider timed out");
      }
      return Buffer.from(files.get(tail[2]) ?? "", "utf8")
        .subarray(Number(tail[1]) - 1)
        .toString("utf8");
    },
    async start(_key: string, _id: string, command: string) {
      commands.push(command);
      return 4242;
    },
    isGone: (err: unknown) => err instanceof Error && err.name === "NotFoundError",
  };
  return { files, commands, state, driver };
});

vi.mock("../src/e2b", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/e2b")>()),
  e2b: fake.driver,
}));

const ORIGIN = "http://localhost:8787";
const WORKOS = "https://api.workos.com";
const VERIFIER = "v".repeat(43);
const E2B_KEY = "e2b_NOTAREALKEY_0123456789abcdef0123456789";
const GITHUB_TOKEN = "ghp_NOTAREALTOKEN0123456789abcdefghijklmnop";
const CLAUDE_LOGIN = JSON.stringify({ claudeAiOauth: { accessToken: "sk-ant-oat-test", refreshToken: "sk-ant-ort-test", expiresAt: 4102444800000 } });

// A claude stream-json run: the init line, one answer, the result. Then the exit line the turn's command writes.
const line = (value: unknown) => `${JSON.stringify(value)}\n`;
const INIT = line({ type: "system", subtype: "init" });
const ANSWER = line({ type: "assistant", message: { content: [{ type: "text", text: "4" }] } });
const RESULT = line({ type: "result", subtype: "success", is_error: false, result: "4", stop_reason: "end_turn" });
const exitLine = (status: number) => `\nagentbase-exit:${status}\n`;

beforeEach(() => {
  fetchMock.activate();
  fetchMock.disableNetConnect();
  fake.files.clear();
  fake.commands.length = 0;
  fake.state.failNext = 0;
  fake.state.gone = false;
  fake.state.sandboxes.clear();
  fake.state.failPauses = 0;
  fake.state.probe = "";
  fake.state.seq = 0;
  fake.state.pauses.length = 0;
});
afterEach(() => {
  fetchMock.deactivate();
  vi.restoreAllMocks();
});

async function signIn(user: string): Promise<{ token: string; userId: string }> {
  fetchMock
    .get(WORKOS)
    .intercept({ path: "/user_management/authenticate", method: "POST" })
    .reply(200, { user: { id: user, email: `${user.toLowerCase()}@example.test` }, access_token: "x" });
  const res = await SELF.fetch(`${ORIGIN}/auth/token`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code: "cli-code", code_verifier: VERIFIER, redirect_uri: "http://127.0.0.1:53123/callback" }),
  });
  return { token: ((await res.json()) as { session: string }).session, userId: user };
}

function call(token: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  return SELF.fetch(`${ORIGIN}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body !== undefined && { "content-type": "application/json" }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

/** Checks a response's status and reads its body. An unread body leaves its request open inside the object, which fails the next test's storage. */
async function expectStatus(response: Promise<Response>, status: number): Promise<void> {
  const res = await response;
  await res.text();
  expect(res.status).toBe(status);
}

/** The E2B key a machine needs, sealed into the user's object the way POST /providers seals it. */
async function saveE2BKey(userId: string): Promise<void> {
  const sealed = sealColumn(vaultKeyring(loadSettings(env)), E2B_KEY);
  await runInDurableObject(userObject(env, userId), (_instance, state) => {
    state.storage.sql.exec(
      "INSERT INTO sandbox_connections (user_id, provider, name, sealed, key_id) VALUES (?, 'e2b', 'default', ?, ?)",
      userId,
      new Uint8Array(sealed.sealed),
      sealed.key_id,
    );
  });
}

/** A machine, a claude login, and a session on the machine. Returns the session id. */
async function startSession(token: string, userId: string, name = "dev", timeoutMinutes = 30): Promise<string> {
  await saveE2BKey(userId);
  await expectStatus(call(token, "POST", "/subscriptions", { provider: "anthropic", credentials: CLAUDE_LOGIN }), 201);
  const machine = (await (await call(token, "POST", "/machines", { name, timeout_minutes: timeoutMinutes })).json()) as { id: string };
  const res = await call(token, "POST", `/machines/${machine.id}/sessions`, { agent: "claude-code" });
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

async function startTurn(token: string, session: string, prompt = "print 2+2") {
  const res = await call(token, "POST", `/agent-sessions/${session}/turns`, { prompt });
  return { res, body: (await res.json()) as { id: string; state: string; error?: string } };
}

/** The log path the command reads, which is the one the fake keeps the turn's output at. */
const logOf = (turn: string) => `$HOME/.agentbase/turns/${turn}/log`;

const alarmOf = (userId: string) => runInDurableObject(userObject(env, userId), (_instance, state) => state.storage.getAlarm());

/** Moves the turns' ends and the idle check's readings back by `minutes`, as if that much time had passed with nothing on the machine. */
async function ageIdleState(userId: string, minutes: number): Promise<void> {
  const at = new Date(Date.now() - minutes * 60_000).toISOString();
  await runInDurableObject(userObject(env, userId), (_instance, state) => {
    state.storage.sql.exec("UPDATE turns SET ended_at = ? WHERE ended_at IS NOT NULL", at);
    state.storage.sql.exec("UPDATE machine_activity SET used_at = ?, changed_at = ?", at, at);
  });
}

/** Runs one pump tick of the user's object now, whether or not the tick is due. */
async function tick(userId: string): Promise<void> {
  await runInDurableObject(userObject(env, userId), (_instance, state) => {
    state.storage.sql.exec("UPDATE jobs SET due_at = '1970-01-01T00:00:00.000Z'");
  });
  await runDurableObjectAlarm(userObject(env, userId));
}

async function readEvents(token: string, session: string, lastEventId?: number) {
  const res = await call(token, "GET", `/agent-sessions/${session}/events`, undefined, lastEventId === undefined ? {} : { "last-event-id": String(lastEventId) });
  const text = await res.text();
  return {
    res,
    events: text
      .split("\n\n")
      .filter((frame) => frame.includes("data: "))
      .map((frame) => {
        const id = Number(/^id: (\d+)/m.exec(frame)![1]);
        const data = JSON.parse(/^data: (.*)$/m.exec(frame)![1]) as { kind: string; [k: string]: unknown };
        return { id, ...data };
      }),
  };
}

/** The stored events, read straight from the object: what the pump has committed, whether or not a client has streamed it. */
function eventRows(userId: string): Promise<{ id: number; kind: string }[]> {
  return runInDurableObject(userObject(env, userId), (_instance, state) =>
    state.storage.sql
      .exec("SELECT id, kind FROM events ORDER BY id")
      .toArray()
      .map((row) => ({ id: Number(row.id), kind: String(row.kind) })),
  );
}

describe("the pump's tick (pure)", () => {
  it("consumes complete lines only, and leaves a partial last line for the next tick", () => {
    const first = planTick(`${INIT}${ANSWER.slice(0, 20)}`, createNormalizer());
    expect(first.events.map((e) => e.kind)).toEqual(["status"]);
    expect(first.consumed).toBe(Buffer.byteLength(INIT));
    expect(first.exit).toBeNull();
  });

  it("reads the exit line and stops there, passing over blank lines", () => {
    const tick = planTick(`${INIT}${RESULT}${exitLine(0)}trailing\n`, createNormalizer());
    expect(tick.exit).toBe(0);
    expect(tick.events.map((e) => e.kind)).toEqual(["status", "turn_end"]);
  });

  it("counts consumed bytes in UTF-8, not characters", () => {
    const text = line({ type: "assistant", message: { content: [{ type: "text", text: "héllo ✓" }] } });
    expect(planTick(text, createNormalizer()).consumed).toBe(Buffer.byteLength(text, "utf8"));
  });

  it("with no complete line, consumes nothing", () => {
    expect(planTick("no newline yet", createNormalizer())).toEqual({ consumed: 0, events: [], exit: null });
  });
});

describe("git credentials in the sandbox", () => {
  const binding: GitBinding = { id: "conn-1", host: "github.com", username: "x-access-token", token: GITHUB_TOKEN };

  it("with no connection, writes nothing", () => {
    expect(gitScript([])).toBeNull();
  });

  it("writes the helper and an owner-only cache file, and never the token in plain text", () => {
    const script = gitScript([binding]) ?? "";
    expect(script).toContain("git-credential-agentbase");
    expect(script).toContain("umask 077");
    expect(script).not.toContain(GITHUB_TOKEN);
    const sent = /printf %s (\S+) \| base64 -d > "?\$?[^ ]*conn-1\.json/.exec(script);
    expect(sent).not.toBeNull();
    const entry = JSON.parse(Buffer.from(sent![1], "base64").toString("utf8"));
    expect(entry).toEqual({ id: "conn-1", hosts: ["github.com"], username: "x-access-token", token: GITHUB_TOKEN });
  });

  it("a session start sends the git setup through the sandbox, once, and stores nothing of the token", async () => {
    const { token, userId } = await signIn("USER_GIT");
    await saveE2BKey(userId);
    await expectStatus(call(token, "POST", "/connections", { connector: "github", key: GITHUB_TOKEN }), 201);
    const machine = (await (await call(token, "POST", "/machines", { name: "git" })).json()) as { id: string };
    await expectStatus(call(token, "POST", `/machines/${machine.id}/sessions`, { agent: "claude-code" }), 201);
    // One script, sent once: its three git config lines are the one host's helper, path and useHttpPath.
    const setups = fake.commands.filter((c) => c.includes("git config --global"));
    expect(setups).toHaveLength(1);
    expect(setups[0].split("git config --global").length - 1).toBe(3);
    expect(fake.commands.join("\n")).not.toContain(GITHUB_TOKEN);
  });
});

describe("settings for the turn limits", () => {
  it("each limit has a default, and an environment value overrides it", () => {
    const bare = { ...env, PUMP_SECONDS: undefined, PUMP_MAX_FAILURES: undefined, MAX_PROMPT_BYTES: undefined };
    const defaults = loadSettings(bare);
    expect(defaults.PUMP_MAX_FAILURES).toBe(5);
    expect(defaults.MAX_PROMPT_BYTES).toBe(64 * 1024);
    expect(loadSettings({ ...bare, PUMP_MAX_FAILURES: "2" }).PUMP_MAX_FAILURES).toBe(2);
    expect(loadSettings(env).PUMP_SECONDS).toBe(3600);
  });
});

describe("a turn", () => {
  it("runs the agent in the sandbox, stores its events in order, and closes the stream when it ends", async () => {
    const { token, userId } = await signIn("USER_TURN");
    const session = await startSession(token, userId);
    const { res, body } = await startTurn(token, session);
    expect(res.status).toBe(201);
    expect(body).toMatchObject({ state: "running", session });
    expect(fake.commands.at(-1)).toContain("--session-id");
    expect(fake.commands.at(-1)).toContain("--permission-mode bypassPermissions");

    fake.files.set(logOf(body.id), `${INIT}${ANSWER}${RESULT}${exitLine(0)}`);
    await tick(userId);

    const { events } = await readEvents(token, session);
    expect(events.map((e) => e.kind)).toEqual(["status", "text", "turn_end"]);
    expect(events.map((e) => e.id)).toEqual([...events.map((e) => e.id)].sort((a, b) => a - b));
    expect(new Set(events.map((e) => e.id)).size).toBe(events.length);
  });

  it("a reconnect with Last-Event-ID gets every later event once, and no gap", async () => {
    const { token, userId } = await signIn("USER_RESUME");
    const session = await startSession(token, userId);
    const { body } = await startTurn(token, session);
    fake.files.set(logOf(body.id), `${INIT}${ANSWER}${RESULT}${exitLine(0)}`);
    await tick(userId);

    const all = (await readEvents(token, session)).events;
    const after = all[0].id;
    const resumed = (await readEvents(token, session, after)).events;
    expect(resumed.map((e) => e.id)).toEqual(all.slice(1).map((e) => e.id));
  });

  it("a partial last line is not stored until its newline arrives", async () => {
    const { token, userId } = await signIn("USER_PARTIAL");
    const session = await startSession(token, userId);
    const { body } = await startTurn(token, session);

    fake.files.set(logOf(body.id), `${INIT}${ANSWER.slice(0, 25)}`);
    await tick(userId);
    expect((await eventRows(userId)).map((e) => e.kind)).toEqual(["status"]);

    fake.files.set(logOf(body.id), `${INIT}${ANSWER}`);
    await tick(userId);
    expect((await eventRows(userId)).map((e) => e.kind)).toEqual(["status", "text"]);
  });

  it("a failed tick stores nothing and the next tick reads the same bytes again", async () => {
    const { token, userId } = await signIn("USER_RETRY");
    const session = await startSession(token, userId);
    const { body } = await startTurn(token, session);
    fake.files.set(logOf(body.id), INIT);

    fake.state.failNext = 1;
    await tick(userId);
    expect(await eventRows(userId)).toEqual([]);

    await tick(userId);
    expect((await eventRows(userId)).map((e) => e.kind)).toEqual(["status"]);
  });

  it("an exit with a non-zero status ends the turn as failed, with one error event", async () => {
    const { token, userId } = await signIn("USER_EXIT");
    const session = await startSession(token, userId);
    const { body } = await startTurn(token, session);
    fake.files.set(logOf(body.id), `${INIT}${exitLine(2)}`);
    await tick(userId);

    const { events } = await readEvents(token, session);
    expect(events.map((e) => e.kind)).toEqual(["status", "error"]);
    expect(events[1]).toMatchObject({ code: "exited" });
    const again = await startTurn(token, session);
    expect(again.res.status).toBe(201);
  });

  it("a sandbox that is gone ends its turn at once, as sandbox_gone", async () => {
    const { token, userId } = await signIn("USER_GONE");
    const session = await startSession(token, userId);
    const { body } = await startTurn(token, session);
    fake.state.gone = true;
    await tick(userId);

    const { events } = await readEvents(token, session);
    expect(events.map((e) => e.kind)).toEqual(["error"]);
    expect(events[0]).toMatchObject({ code: "sandbox_gone" });
  });

  it("five failed ticks in a row end the turn as failed with cause pump", async () => {
    const { token, userId } = await signIn("USER_PUMP");
    const session = await startSession(token, userId);
    const { body } = await startTurn(token, session);
    fake.state.failNext = 100;
    for (let i = 0; i < loadSettings(env).PUMP_MAX_FAILURES; i++) await tick(userId);

    const { events } = await readEvents(token, session);
    expect(events).toEqual([expect.objectContaining({ kind: "error", code: "pump" })]);
    const started = await startTurn(token, session);
    expect(started.res.status).toBe(201);
    expect(body.id).not.toBe(started.body.id);
  });

  it("a second turn while one runs is a 409", async () => {
    const { token, userId } = await signIn("USER_BUSY");
    const session = await startSession(token, userId);
    expect((await startTurn(token, session)).res.status).toBe(201);
    expect((await startTurn(token, session)).res.status).toBe(409);
  });

  it("a second turn resumes the conversation; the first one started it", async () => {
    const { token, userId } = await signIn("USER_RESUME_CONVO");
    const session = await startSession(token, userId);
    const first = await startTurn(token, session);
    fake.files.set(logOf(first.body.id), `${INIT}${exitLine(0)}`);
    await tick(userId);
    await startTurn(token, session, "and again");
    expect(fake.commands.at(-1)).toContain("--resume");
  });

  it("a prompt over MAX_PROMPT_BYTES is a 400 that names the field", async () => {
    const { token, userId } = await signIn("USER_BIG");
    const session = await startSession(token, userId);
    const res = await call(token, "POST", `/agent-sessions/${session}/turns`, { prompt: "x".repeat(loadSettings(env).MAX_PROMPT_BYTES + 1) });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "invalid request: prompt" });
  });

  it("a session whose policy the agent has no mode for is refused until approvals exist (P4.3, rule 2)", async () => {
    const { token, userId } = await signIn("USER_ASK");
    const session = await startSession(token, userId);
    await runInDurableObject(userObject(env, userId), (_instance, state) => {
      state.storage.sql.exec("UPDATE agent_sessions SET policy = 'ask' WHERE id = ?", session);
    });
    const { res } = await startTurn(token, session);
    expect(res.status).toBe(409);
    expect(fake.commands.some((c) => c.includes("--permission-mode"))).toBe(false);
  });

  it("once every turn has ended and the idle check has paused the machine, the object has no alarm set", async () => {
    const { token, userId } = await signIn("USER_NOALARM");
    const session = await startSession(token, userId);
    const { body } = await startTurn(token, session);
    fake.files.set(logOf(body.id), `${INIT}${exitLine(0)}`);
    await tick(userId);
    // The idle check is scheduled while the sandbox lives, so the alarm stays set until the machine is paused (P4.2).
    await tick(userId);
    expect(await alarmOf(userId)).not.toBeNull();
    await ageIdleState(userId, 31); // past the machine's 30 idle minutes
    await tick(userId);
    expect(await alarmOf(userId)).toBeNull();
  });

  it("a session another user owns is not found", async () => {
    const owner = await signIn("USER_OWNER");
    const session = await startSession(owner.token, owner.userId);
    const other = await signIn("USER_OTHER");
    expect((await startTurn(other.token, session)).res.status).toBe(404);
    expect((await readEvents(other.token, session)).res.status).toBe(404);
  });
});

// --- The idle check (P4.2): the rules on their own, then the check in the object. The readings are in machine_activity. ---

const MIN = 60_000;
const STALE = 60 * MIN;

describe("the idle rules (pure)", () => {
  it("reads each tmux session line and passes over anything else", () => {
    const output = ["agentbase-tmux 1 1700000000", "agentbase-tmux 0 1700000500", "agentbase-tmux junk", "noise", "agentbase-tmux 1 2 3"].join("\n");
    expect(parseTerminals(output)).toEqual([
      { attached: 1, activity: 1700000000 },
      { attached: 0, activity: 1700000500 },
    ]);
  });

  it("a first look is a change: nothing is idle before a full idle time has passed", () => {
    const v = assess([], undefined, { now: 1000, working: false, staleMs: STALE });
    expect(v).toEqual({ kind: "idle", reading: { fingerprint: "[]", changedAt: 1000 }, since: 1000 });
  });

  it("an attached terminal is in use while its output moves; once it has stood still for the stale time, idle since the last change", () => {
    const attached = (activity: number) => [{ attached: 1, activity }];
    const first = assess(attached(100), undefined, { now: 0, working: false, staleMs: STALE });
    const moved = assess(attached(200), first.reading, { now: 50 * MIN, working: false, staleMs: STALE });
    expect(moved.kind).toBe("in-use");
    const still = assess(attached(200), moved.reading, { now: 50 * MIN + STALE - 1, working: false, staleMs: STALE });
    expect(still.kind).toBe("in-use");
    const stale = assess(attached(200), still.reading, { now: 50 * MIN + STALE, working: false, staleMs: STALE });
    expect(stale).toMatchObject({ kind: "idle", since: 50 * MIN });
  });

  it("a turn that runs keeps the machine up; once it ends, the idle time counts from its end", () => {
    expect(assess([], undefined, { now: 0, working: true, staleMs: STALE }).kind).toBe("in-use");
    const v = assess([], { fingerprint: "[]", changedAt: 0 }, { now: 30 * MIN, working: false, lastUse: 25 * MIN, staleMs: STALE });
    expect(v).toMatchObject({ kind: "idle", since: 25 * MIN });
  });

  it("a stored reading keeps its change time, so a wake from sleep does not reset the idle clock", () => {
    const v = assess([], { fingerprint: "[]", changedAt: 5 * MIN }, { now: 600 * MIN, working: false, staleMs: STALE });
    expect(v).toMatchObject({ kind: "idle", since: 5 * MIN });
  });

  it("the probe lists the sandbox's tmux sessions", () => {
    expect(ACTIVITY_SCRIPT).toContain("tmux list-sessions");
  });

  it("the idle settings have defaults, and an environment value overrides each", () => {
    expect(loadSettings(env).IDLE_CHECK_SECONDS).toBe(3600);
    expect(loadSettings(env).IDLE_STALE_MINUTES).toBe(60);
    const overridden = loadSettings({ ...env, IDLE_CHECK_SECONDS: "5", IDLE_STALE_MINUTES: "7" });
    expect([overridden.IDLE_CHECK_SECONDS, overridden.IDLE_STALE_MINUTES]).toEqual([5, 7]);
  });
});

const stateOf = (userId: string, name: string) =>
  runInDurableObject(userObject(env, userId), (_instance, state) => {
    const [row] = state.storage.sql.exec("SELECT state FROM machines WHERE name = ?", name).toArray();
    return row?.state;
  });

describe("the idle check in the object (P4.2)", () => {
  it("a machine with a 2-minute idle time is paused a few minutes after its last turn ends, and the object has no alarm then", async () => {
    const { token, userId } = await signIn("IDLE_TWO_MIN");
    const session = await startSession(token, userId, "dev", 2);
    const { body: turn } = await startTurn(token, session);
    fake.files.set(logOf(turn.id), `${INIT}${exitLine(0)}`);
    await tick(userId); // the turn ends
    await tick(userId); // the check reads the machine once it has ended
    expect(fake.commands).toContain(ACTIVITY_SCRIPT);
    expect(await stateOf(userId, "dev")).toBe("running");

    await ageIdleState(userId, 3);
    await tick(userId);
    expect(fake.state.pauses).toEqual(["sbx_1"]);
    expect(await stateOf(userId, "dev")).toBe("paused");
    expect(await alarmOf(userId)).toBeNull();
  });

  it("a turn that runs keeps the machine up, and its sandbox is not probed", async () => {
    const { token, userId } = await signIn("IDLE_RUNNING");
    const session = await startSession(token, userId, "dev", 2);
    await startTurn(token, session); // no exit line: the turn keeps running
    await tick(userId);
    fake.commands.length = 0;
    await ageIdleState(userId, 120);
    await tick(userId);
    expect(fake.commands.some((c) => c === ACTIVITY_SCRIPT)).toBe(false);
    expect(fake.state.pauses).toEqual([]);
    expect(await stateOf(userId, "dev")).toBe("running");
  });

  it("a pause that fails is tried again on the next pass, and the check stays scheduled meanwhile", async () => {
    const { token, userId } = await signIn("IDLE_RETRY");
    const session = await startSession(token, userId, "dev", 2);
    const { body: turn } = await startTurn(token, session);
    fake.files.set(logOf(turn.id), `${INIT}${exitLine(0)}`);
    await tick(userId);
    await tick(userId);
    await ageIdleState(userId, 3);

    fake.state.failPauses = 1;
    await tick(userId);
    expect(fake.state.pauses).toEqual([]);
    expect(await stateOf(userId, "dev")).toBe("running");
    expect(await alarmOf(userId)).not.toBeNull();

    await tick(userId);
    expect(fake.state.pauses).toEqual(["sbx_1"]);
    expect(await stateOf(userId, "dev")).toBe("paused");
  });

  it("a terminal attached with fresh output keeps the sandbox up; once its output has stood still for the stale time, it is paused", async () => {
    const { token, userId } = await signIn("IDLE_TERMINAL");
    await startSession(token, userId, "dev", 30);
    fake.state.probe = `agentbase-tmux 1 ${Math.floor(Date.now() / 1000)}`;
    await tick(userId); // the first reading is stored

    await ageIdleState(userId, 3);
    await tick(userId);
    expect(await stateOf(userId, "dev")).toBe("running");

    await ageIdleState(userId, 120);
    await tick(userId);
    expect(fake.state.pauses).toEqual(["sbx_1"]);
  });

  it("no live sandbox, no alarm: a machine that was never started has none, and one starts it when a session does", async () => {
    const { token, userId } = await signIn("IDLE_NONE");
    await saveE2BKey(userId);
    await expectStatus(call(token, "POST", "/machines", { name: "dev" }), 201);
    expect(await alarmOf(userId)).toBeNull();

    const [machine] = (await (await call(token, "GET", "/machines")).json()) as { id: string }[];
    await expectStatus(call(token, "POST", `/machines/${machine.id}/sessions`, { agent: "claude-code" }), 201);
    expect(await alarmOf(userId)).not.toBeNull();
  });
});
