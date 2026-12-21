// P4.1: turns, events and git credentials. P5.2: approvals. The sandbox is replaced by an in-memory fake that keeps each turn's log and its
// approval mailbox as files, so these tests show what the Worker and the pump ask of E2B and what they store. Each pump tick runs with
// runDurableObjectAlarm, never on a timer.
import { SELF, env, fetchMock, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { userObject } from "../src/access";
import { loadSettings, vaultKeyring } from "../src/settings";
import { sealColumn } from "../src/vault";
import { gitScript, type GitBinding } from "../src/git";
import { planTick } from "../src/turns";
import { mailboxOf } from "../../src/agent/approvals.ts";
import { createNormalizer } from "../../src/agents/claude-code/stream.ts";

// The fake sandbox. Each turn's log is a file the fake keeps; `tail` reads it from an offset, as the pump does.
const fake = vi.hoisted(() => {
  const files = new Map<string, string>();
  const commands: string[] = [];
  const state = { failNext: 0, gone: false, seq: 0, sandboxes: new Set<string>() };
  const driver = {
    timeout: { min: 1, max: 1440 },
    async create() {
      const id = `sbx_${++state.seq}`;
      state.sandboxes.add(id);
      return id;
    },
    async pause() {},
    async resume() {},
    async destroy() {},
    async list() {
      return [...state.sandboxes].map((id) => ({ id, state: "running" as const, metadata: {} }));
    },
    async run(_key: string, _id: string, command: string) {
      commands.push(command);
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

/** A machine, a claude login, and a session on the machine. Returns the session id. The policy is `all` unless a test asks for another. */
async function startSession(token: string, userId: string, name = "dev", policy: "ask" | "edits" | "all" = "all"): Promise<string> {
  await saveE2BKey(userId);
  await expectStatus(call(token, "POST", "/subscriptions", { provider: "anthropic", credentials: CLAUDE_LOGIN }), 201);
  const machine = (await (await call(token, "POST", "/machines", { name, provider: "e2b" })).json()) as { id: string };
  const res = await call(token, "POST", `/machines/${name}/sessions`, { agent: "claude-code", policy });
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

/** Starts a turn. The answer is the local server's `{ turn, state }`; `body.id` is the turn's id, for the tests that name it. */
async function startTurn(token: string, session: string, text = "print 2+2") {
  const res = await call(token, "POST", `/agent-sessions/${session}/turns`, { text });
  const answer = (await res.json()) as { turn?: string; state?: string; error?: string };
  return { res, body: { ...answer, id: answer.turn ?? "", state: answer.state ?? "" } };
}

/** The log path the command reads, which is the one the fake keeps the turn's output at. */
const logOf = (turn: string) => `$HOME/.agentbase/turns/${turn}/log`;

/** Runs one pump tick of the user's object now, whether or not the tick is due. A due job is one whose time has passed; setAlarm refuses the epoch itself. */
async function tick(userId: string): Promise<void> {
  const due = new Date(Date.now() - 1000).toISOString();
  await runInDurableObject(userObject(env, userId), (_instance, state) => {
    state.storage.sql.exec("UPDATE jobs SET due_at = ?", due);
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
    const machine = (await (await call(token, "POST", "/machines", { name: "git", provider: "e2b" })).json()) as { id: string };
    await expectStatus(call(token, "POST", `/machines/git/sessions`, { agent: "claude-code" }), 201);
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

  it("the approval timings have defaults that match the local server's (600 s deadline, 10 s grace), and the open-request tick is 1 s", () => {
    const bare = { ...env, APPROVAL_SECONDS: undefined, APPROVAL_GRACE_SECONDS: undefined, APPROVAL_PUMP_SECONDS: undefined };
    const defaults = loadSettings(bare);
    expect(defaults).toMatchObject({ APPROVAL_SECONDS: 600, APPROVAL_GRACE_SECONDS: 10, APPROVAL_PUMP_SECONDS: 1 });
    expect(loadSettings({ ...bare, APPROVAL_SECONDS: "30" }).APPROVAL_SECONDS).toBe(30);
  });
});

describe("a turn", () => {
  it("runs the agent in the sandbox, stores its events in order, and closes the stream when it ends", async () => {
    const { token, userId } = await signIn("USER_TURN");
    const session = await startSession(token, userId);
    const { res, body } = await startTurn(token, session);
    expect(res.status).toBe(202);
    expect(body).toMatchObject({ state: "running" });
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
    expect(again.res.status).toBe(202);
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
    expect(started.res.status).toBe(202);
    expect(body.id).not.toBe(started.body.id);
  });

  it("a second turn while one runs is a 409", async () => {
    const { token, userId } = await signIn("USER_BUSY");
    const session = await startSession(token, userId);
    expect((await startTurn(token, session)).res.status).toBe(202);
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
    const res = await call(token, "POST", `/agent-sessions/${session}/turns`, { text: "x".repeat(loadSettings(env).MAX_PROMPT_BYTES + 1) });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "invalid request: text" });
  });

  it("when every turn has ended, only the daily backup keeps the alarm", async () => {
    const { token, userId } = await signIn("USER_NOALARM");
    const session = await startSession(token, userId);
    const { body } = await startTurn(token, session);
    fake.files.set(logOf(body.id), `${INIT}${exitLine(0)}`);
    await tick(userId);
    const { alarm, backup } = await runInDurableObject(userObject(env, userId), async (_instance, state) => ({
      alarm: await state.storage.getAlarm(),
      backup: state.storage.kv.get<number>("next_backup"),
    }));
    expect(backup).toBeTypeOf("number");
    expect(alarm).toBe(backup);
  });

  it("a user at the concurrent-turn quota gets a 429 on the next turn, and a turn that ends frees its slot", async () => {
    const { token, userId } = await signIn("USER_TURN_QUOTA");
    const limit = loadSettings(env).QUOTA_CONCURRENT_TURNS;
    const first = await startSession(token, userId);
    // More sessions on the same machine: one running turn per session, so only the quota can refuse the last.
    const [{ name: machine }] = (await (await call(token, "GET", "/machines")).json()) as { name: string }[];
    const sessions = [first];
    for (let i = 1; i <= limit; i++) {
      const res = await call(token, "POST", `/machines/${machine}/sessions`, { agent: "claude-code" });
      expect(res.status).toBe(201);
      sessions.push(((await res.json()) as { id: string }).id);
    }

    const running: string[] = [];
    for (const session of sessions.slice(0, limit)) {
      const started = await startTurn(token, session);
      expect(started.res.status).toBe(202);
      running.push(started.body.id);
    }
    const over = await startTurn(token, sessions[limit]);
    expect(over.res.status).toBe(429);
    expect(over.body).toMatchObject({ error: "quota", quota: "concurrent_turns", limit });
    expect(await eventRows(userId)).toEqual([]);

    fake.files.set(logOf(running[0]), `${INIT}${exitLine(0)}`);
    await tick(userId);
    expect((await startTurn(token, sessions[limit])).res.status).toBe(202);
  });

  it("a session another user owns is not found", async () => {
    const owner = await signIn("USER_OWNER");
    const session = await startSession(owner.token, owner.userId);
    const other = await signIn("USER_OTHER");
    expect((await startTurn(other.token, session)).res.status).toBe(404);
    expect((await readEvents(other.token, session)).res.status).toBe(404);
  });
});

// --- Approvals (P5.2). The hook writes the mailbox; the pump stores its requests; the answer goes back through the sandbox. ---

/** One mailbox line as the hook writes it: the request, its tool and input, and the deadline in epoch seconds. */
const request = (id: string, deadline: number, tool = "Bash") => `${JSON.stringify({ id, tool, input: { command: "ls" }, deadline })}\n`;
const REQ = "0123456789abcdef";
const now = () => Math.floor(Date.now() / 1000);
const BASH_CALL = line({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }] } });

async function answer(token: string, session: string, requestId: string, decision: "allow" | "deny") {
  return call(token, "POST", `/agent-sessions/${session}/approvals`, { request: requestId, decision });
}

/** The sandbox commands that wrote an answer, which is what an answer that reaches the sandbox looks like. */
const answersWritten = () => fake.commands.filter((c) => c.includes(".ans.json.tmp"));

/** The stored events of the user's sessions with their payloads: what the pump committed, whether or not a client has streamed them. */
function storedPayloads(userId: string): Promise<Record<string, unknown>[]> {
  return runInDurableObject(userObject(env, userId), (_instance, state) =>
    state.storage.sql
      .exec("SELECT payload FROM events ORDER BY id")
      .toArray()
      .map((row) => JSON.parse(String(row.payload)) as Record<string, unknown>),
  );
}

/** The alarm's time, in ms from now. */
const alarmIn = (userId: string) =>
  runInDurableObject(userObject(env, userId), async (_instance, state) => {
    const at = await state.storage.getAlarm();
    return at === null ? null : at - Date.now();
  });

describe("approvals (P5.2)", () => {
  it("a session that asks places the hook and its mailbox, and its run carries the hook as Claude Code's PreToolUse hook", async () => {
    const { token, userId } = await signIn("USER_HOOK");
    const session = await startSession(token, userId, "dev", "ask");
    await startTurn(token, session);

    expect(fake.commands.some((c) => c.includes("approval-hook.sh"))).toBe(true);
    const run = fake.commands.at(-1)!;
    expect(run).toContain("--permission-mode default");
    expect(run).toContain("--settings");
    expect(run).toContain("PreToolUse");
    expect(run).not.toContain("bypassPermissions");
  });

  it("a session with policy all has no hook and no mailbox: its run is in bypass mode", async () => {
    const { token, userId } = await signIn("USER_NOHOOK");
    const session = await startSession(token, userId, "dev", "all");
    const { body } = await startTurn(token, session);
    fake.files.set(logOf(body.id), `${INIT}${exitLine(0)}`);
    await tick(userId);

    expect(fake.commands.some((c) => c.includes("approval-hook.sh"))).toBe(false);
    const run = fake.commands.filter((c) => c.includes("--permission-mode")).at(-1)!;
    expect(run).toContain("--permission-mode bypassPermissions");
    expect(run).not.toContain("PreToolUse");
    expect(fake.commands.some((c) => c.includes(".req.jsonl"))).toBe(false);
  });

  it("a tool call the hook holds is stored as an approval request, and the mailbox offset moves with the log's", async () => {
    const { token, userId } = await signIn("USER_REQ");
    const session = await startSession(token, userId, "dev", "ask");
    const { body } = await startTurn(token, session);
    fake.files.set(logOf(body.id), `${INIT}${BASH_CALL}`);
    fake.files.set(mailboxOf(body.id), request(REQ, now() + 600));
    await tick(userId);

    // The turn is still running, so the stream would stay open: the stored rows are read instead.
    expect((await eventRows(userId)).map((e) => e.kind)).toEqual(["status", "tool_start", "approval_request"]);
    expect((await storedPayloads(userId)).at(-1)).toMatchObject({ kind: "approval_request", request: REQ, tool: "Bash", tool_kind: "execute", input: { command: "ls" } });

    const offsets = await runInDurableObject(userObject(env, userId), (_instance, state) =>
      state.storage.sql.exec("SELECT read_offset, approval_offset FROM turns WHERE id = ?", body.id).one(),
    );
    expect(Number(offsets.approval_offset)).toBe(Buffer.byteLength(request(REQ, now() + 600)));
  });

  it("a request line cut off mid-write is not stored until its newline arrives", async () => {
    const { token, userId } = await signIn("USER_MAILPART");
    const session = await startSession(token, userId, "dev", "ask");
    const { body } = await startTurn(token, session);
    const full = request(REQ, now() + 600);

    fake.files.set(mailboxOf(body.id), full.slice(0, 30));
    await tick(userId);
    expect((await eventRows(userId)).map((e) => e.kind)).toEqual([]);

    fake.files.set(mailboxOf(body.id), full);
    await tick(userId);
    expect((await eventRows(userId)).map((e) => e.kind)).toEqual(["approval_request"]);
  });

  it("an allow answer is written into the sandbox the way the hook reads it, and the request is closed to a second answer", async () => {
    const { token, userId } = await signIn("USER_ALLOW");
    const session = await startSession(token, userId, "dev", "ask");
    const { body } = await startTurn(token, session);
    fake.files.set(mailboxOf(body.id), request(REQ, now() + 600));
    await tick(userId);

    await expectStatus(answer(token, session, REQ, "allow"), 204);
    const [written] = answersWritten();
    expect(written).toMatch(new RegExp(`mv '/tmp/agentbase/approvals/${REQ}\\.ans\\.json\\.tmp' '/tmp/agentbase/approvals/${REQ}\\.ans\\.json'$`));
    expect(written).toContain(Buffer.from(JSON.stringify({ decision: "allow" })).toString("base64"));
    await expectStatus(answer(token, session, REQ, "deny"), 409);
    expect(answersWritten()).toHaveLength(1);
  });

  it("an answer after the hook's deadline is a 409, and nothing is written to the sandbox", async () => {
    const { token, userId } = await signIn("USER_LATE");
    const session = await startSession(token, userId, "dev", "ask");
    const { body } = await startTurn(token, session);
    fake.files.set(mailboxOf(body.id), request(REQ, now() - 1));
    await tick(userId);

    await expectStatus(answer(token, session, REQ, "allow"), 409);
    expect(answersWritten()).toEqual([]);
  });

  it("an answer to a request the session does not have is a 404", async () => {
    const { token, userId } = await signIn("USER_NOREQ");
    const session = await startSession(token, userId, "dev", "ask");
    await startTurn(token, session);
    await expectStatus(answer(token, session, REQ, "allow"), 404);
    expect(answersWritten()).toEqual([]);
  });

  it("a request is closed once its turn has ended, so a late answer is a 409", async () => {
    const { token, userId } = await signIn("USER_CLOSED");
    const session = await startSession(token, userId, "dev", "ask");
    const { body } = await startTurn(token, session);
    fake.files.set(mailboxOf(body.id), request(REQ, now() + 600));
    await tick(userId);
    fake.files.set(logOf(body.id), `${INIT}${exitLine(0)}`);
    await tick(userId);

    await expectStatus(answer(token, session, REQ, "allow"), 409);
    expect(answersWritten()).toEqual([]);
  });

  it("while a request is open the next tick is the approval interval away; with none open it is the quiet interval", async () => {
    const { token, userId } = await signIn("USER_CADENCE");
    const session = await startSession(token, userId, "dev", "ask");
    const { body } = await startTurn(token, session);

    fake.files.set(mailboxOf(body.id), request(REQ, now() + 600));
    await tick(userId);
    expect(await alarmIn(userId)).toBeLessThanOrEqual(loadSettings(env).APPROVAL_PUMP_SECONDS * 1000);

    await expectStatus(answer(token, session, REQ, "allow"), 204);
    await tick(userId);
    expect(await alarmIn(userId)).toBeGreaterThan(loadSettings(env).APPROVAL_PUMP_SECONDS * 1000);
  });

  it("a request that is past its deadline when the pump reads it is stored, and an answer to it is a 409", async () => {
    const { token, userId } = await signIn("USER_PAST");
    const session = await startSession(token, userId, "dev", "ask");
    const { body } = await startTurn(token, session);
    fake.files.set(mailboxOf(body.id), request(REQ, now() - 3600));
    await tick(userId);

    expect((await eventRows(userId)).map((e) => e.kind)).toEqual(["approval_request"]);
    await expectStatus(answer(token, session, REQ, "allow"), 409);
  });

  it("another user's session is not found by an answer", async () => {
    const owner = await signIn("USER_APPROVER");
    const session = await startSession(owner.token, owner.userId, "dev", "ask");
    const { body } = await startTurn(owner.token, session);
    fake.files.set(mailboxOf(body.id), request(REQ, now() + 600));
    await tick(owner.userId);

    const other = await signIn("USER_INTRUDER");
    await expectStatus(answer(other.token, session, REQ, "allow"), 404);
    expect(answersWritten()).toEqual([]);
  });
});

