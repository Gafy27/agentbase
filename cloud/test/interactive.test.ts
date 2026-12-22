// Interactive sessions (POST /agent-session, its end) and the headless routes under the local contract (POST /agent-sessions and its
// /:id routes). The sandbox is an in-memory fake that records each command it is given, so these tests show what the Worker asks of E2B.
// The launch's text is checked in launch.test.ts; here the flow, the stored rows and the refusals are.
import { SELF, env, fetchMock, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { userObject } from "../src/access";
import { loadSettings, vaultKeyring } from "../src/settings";
import { openColumn, sealColumn } from "../src/vault";

const fake = vi.hoisted(() => {
  const commands: string[] = [];
  const state = { goneNext: 0, readBack: "", seq: 0, sandboxes: new Set<string>() };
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
      if (state.goneNext > 0) {
        state.goneNext -= 1;
        throw Object.assign(new Error("sandbox not found"), { name: "NotFoundError" });
      }
      // The login read-back: the file the agent may have refreshed, as the fake sandbox holds it.
      if (command.startsWith("cat ") && command.includes(".credentials.json")) return state.readBack;
      return "";
    },
    async start(_key: string, _id: string, command: string) {
      commands.push(command);
      return 4242;
    },
    isGone: (err: unknown) => err instanceof Error && err.name === "NotFoundError",
  };
  return { commands, state, driver };
});

vi.mock("../src/e2b", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/e2b")>()),
  e2b: fake.driver,
}));

const ORIGIN = "http://localhost:8787";
const WORKOS = "https://api.workos.com";
const VERIFIER = "v".repeat(43);
const E2B_KEY = "e2b_NOTAREALKEY_0123456789abcdef0123456789";
const CLAUDE_LOGIN = JSON.stringify({ claudeAiOauth: { accessToken: "sk-ant-oat-test", refreshToken: "sk-ant-ort-test", expiresAt: 4102444800000 } });
const REFRESHED_LOGIN = JSON.stringify({ claudeAiOauth: { accessToken: "sk-ant-oat-fresh", refreshToken: "sk-ant-ort-fresh", expiresAt: 4102444800000 } });
const LOGIN_TOKEN = (text: string) => (JSON.parse(text) as { claudeAiOauth: { accessToken: string } }).claudeAiOauth.accessToken;

beforeEach(() => {
  fetchMock.activate();
  fetchMock.disableNetConnect();
  fake.commands.length = 0;
  fake.state.goneNext = 0;
  fake.state.readBack = "";
  fake.state.seq = 0;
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
  // Each user signs in from its own address: the auth limiter counts per IP, and the test file signs in more often than its limit a minute.
  const res = await SELF.fetch(`${ORIGIN}/auth/token`, {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": user },
    body: JSON.stringify({ code: "cli-code", code_verifier: VERIFIER, redirect_uri: "http://127.0.0.1:53123/callback" }),
  });
  return { token: ((await res.json()) as { session: string }).session, userId: user };
}

function call(token: string, method: string, path: string, body?: unknown) {
  return SELF.fetch(`${ORIGIN}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body !== undefined && { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

/** Reads the status and the body, so no response is left open inside the object. */
async function expectStatus(response: Promise<Response>, status: number): Promise<string> {
  const res = await response;
  const text = await res.text();
  expect(res.status).toBe(status);
  return text;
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

/** The stored claude login, opened, and its raw sealed bytes (to see whether it was rewritten). */
async function storedLogin(userId: string): Promise<{ plain: string; raw: string }> {
  const row = await runInDurableObject(userObject(env, userId), (_instance, state) =>
    state.storage.sql.exec("SELECT sealed, key_id FROM subscriptions WHERE user_id = ? AND provider = 'anthropic'", userId).one(),
  );
  const sealed = new Uint8Array(row.sealed as ArrayBuffer);
  return { plain: openColumn(vaultKeyring(loadSettings(env)), sealed, row.key_id as string | null), raw: Buffer.from(sealed).toString("hex") };
}

async function turnState(userId: string, turn: string): Promise<string> {
  return runInDurableObject(userObject(env, userId), (_instance, state) =>
    String(state.storage.sql.exec("SELECT state FROM turns WHERE id = ?", turn).one().state),
  );
}

/** A user with a key, a login and a machine named dev. Returns the token and the machine's id. */
async function setUp(user: string): Promise<{ token: string; userId: string; machine: string }> {
  const { token, userId } = await signIn(user);
  await saveE2BKey(userId);
  await expectStatus(call(token, "POST", "/subscriptions", { provider: "anthropic", credentials: CLAUDE_LOGIN }), 201);
  const machine = (await (await call(token, "POST", "/machines", { name: "dev", provider: "e2b" })).json()) as { id: string };
  return { token, userId, machine: machine.id };
}

async function startInteractive(token: string, body: Record<string, unknown> = {}) {
  const res = await call(token, "POST", "/agent-session", { name: "dev", ...body });
  const text = await res.text();
  return { res, text, body: JSON.parse(text) as { session: string; sandboxId: string; provider: string; attach: string; command: string; notices: string[] } };
}

describe("POST /agent-session", () => {
  it("starts Claude Code in a tmux session in the sandbox, and answers the pty attach", async () => {
    const { token, userId } = await setUp("USER_INTERACTIVE");
    const { res, text, body } = await startInteractive(token);
    expect(res.status).toBe(201);
    expect(body).toMatchObject({ provider: "e2b", attach: "pty", sandboxId: "sbx_1" });
    expect(body.command).toMatch(new RegExp(`^tmux new-session -A -s ${body.session} `));
    expect(body.notices).toContain("tools: none, the cloud does not offer connector tools yet");
    // The tmux session starts once, detached, with the launch in it.
    const start = fake.commands.find((c) => c.includes(`tmux has-session -t ${body.session}`));
    expect(start).toContain(`tmux new-session -d -s ${body.session}`);
    expect(start).toContain("--session-id");
    // The login is placed in the config dir, and never in the answer.
    expect(fake.commands.some((c) => c.includes(Buffer.from(CLAUDE_LOGIN).toString("base64")))).toBe(true);
    expect(text).not.toContain("sk-ant-oat-test");
    expect(text).not.toContain("sk-ant");
    // The session is stored on the user's object, with the default model.
    expect(await (await call(token, "GET", `/agent-sessions/${body.session}`)).json()).toMatchObject({ id: body.session, model: "claude-opus-5-5" });
    expect((await storedLogin(userId)).plain).toBe(CLAUDE_LOGIN);
  });

  it("a resumed session keeps its id, and its conversation is resumed", async () => {
    const { token } = await setUp("USER_RESUME");
    const first = await startInteractive(token);
    const again = await startInteractive(token, { resume: first.body.session });
    expect(again.res.status).toBe(201);
    expect(again.body.session).toBe(first.body.session);
    expect(fake.commands.some((c) => c.includes("--resume"))).toBe(true);
  });

  it("a resumed session takes no repo", async () => {
    const { token } = await setUp("USER_RESUME_REPO");
    const first = await startInteractive(token);
    const res = await call(token, "POST", "/agent-session", { name: "dev", resume: first.body.session, repo: "https://example.com/team/app.git" });
    expect(res.status).toBe(409);
  });

  it("refuses a session it cannot find, one on another machine, and an agent or model it cannot run", async () => {
    const { token } = await setUp("USER_REFUSALS");
    expect((await call(token, "POST", "/agent-session", { name: "missing" })).status).toBe(404);
    expect((await call(token, "POST", "/agent-session", { name: "dev", resume: "9b1e5a36-6f1d-4c1e-8a4f-2d7c1b0e5f10" })).status).toBe(404);
    const codex = await call(token, "POST", "/agent-session", { name: "dev", agent: "codex" });
    expect(codex.status).toBe(409);
    expect(await codex.json()).toMatchObject({ error: "codex has no interactive session in the cloud yet" });
    const model = await call(token, "POST", "/agent-session", { name: "dev", model: "gpt-6.1-terra" });
    expect(model.status).toBe(409);
    expect(await model.json()).toMatchObject({ error: "gpt-6.1-terra is not a model Claude Code runs" });
  });

  it("with no Claude Code login, names the login and starts nothing", async () => {
    const { token, userId } = await signIn("USER_NO_LOGIN");
    await saveE2BKey(userId);
    await call(token, "POST", "/machines", { name: "dev", provider: "e2b" });
    const res = await call(token, "POST", "/agent-session", { name: "dev" });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "no Claude Code login: add one with POST /subscriptions" });
    expect(fake.commands).toEqual([]);
  });

  it("a sandbox the provider removed is replaced, and a new session starts in the new one", async () => {
    const { token } = await setUp("USER_GONE");
    fake.state.goneNext = 1;
    const { res, body } = await startInteractive(token);
    expect(res.status).toBe(201);
    expect(body.sandboxId).toBe("sbx_2");
  });

  it("a resumed session whose sandbox is gone is a 409: its conversation was on that sandbox", async () => {
    const { token } = await setUp("USER_GONE_RESUME");
    const first = await startInteractive(token);
    fake.state.goneNext = 1;
    const res = await call(token, "POST", "/agent-session", { name: "dev", resume: first.body.session });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: expect.stringContaining("conversation is gone") });
  });
});

describe("POST /agent-session/end", () => {
  it("reads a login the agent refreshed back, and stores it", async () => {
    const { token, userId } = await setUp("USER_END_REFRESH");
    const { body } = await startInteractive(token);
    fake.state.readBack = REFRESHED_LOGIN;
    await expectStatus(call(token, "POST", "/agent-session/end", { name: "dev", session: body.session }), 204);
    expect(LOGIN_TOKEN((await storedLogin(userId)).plain)).toBe("sk-ant-oat-fresh");
  });

  it("a read-back that is not a login is ignored: the stored login stays", async () => {
    const { token, userId } = await setUp("USER_END_JUNK");
    const { body } = await startInteractive(token);
    const before = (await storedLogin(userId)).raw;
    fake.state.readBack = "not a login";
    await expectStatus(call(token, "POST", "/agent-session/end", { name: "dev", session: body.session }), 204);
    expect((await storedLogin(userId)).raw).toBe(before);
  });

  it("an unchanged login is not rewritten", async () => {
    const { token, userId } = await setUp("USER_END_SAME");
    const { body } = await startInteractive(token);
    const before = (await storedLogin(userId)).raw;
    fake.state.readBack = CLAUDE_LOGIN;
    await expectStatus(call(token, "POST", "/agent-session/end", { name: "dev", session: body.session }), 204);
    expect((await storedLogin(userId)).raw).toBe(before);
  });

  it("a session that is not on the machine ends with 204 and changes nothing", async () => {
    const { token, userId } = await setUp("USER_END_NONE");
    fake.state.readBack = REFRESHED_LOGIN;
    await expectStatus(call(token, "POST", "/agent-session/end", { name: "dev", session: "9b1e5a36-6f1d-4c1e-8a4f-2d7c1b0e5f10" }), 204);
    expect(LOGIN_TOKEN((await storedLogin(userId)).plain)).toBe("sk-ant-oat-test");
  });
});

describe("the headless routes under the local contract", () => {
  it("POST /agent-sessions names the machine in its body, and GET reads the session back", async () => {
    const { token } = await setUp("USER_HEADLESS_CREATE");
    const res = await call(token, "POST", "/agent-sessions", { machine: "dev", agent: "claude-code" });
    expect(res.status).toBe(201);
    const created = (await res.json()) as { id: string; machine: unknown; model: string; models: { id: string }[] };
    expect(created).toMatchObject({ machine: { name: "dev", kind: "sandbox", state: "running" }, model: "claude-opus-5-5" });
    expect(created.models.map((m) => m.id)).toEqual(["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"]);
    expect(await (await call(token, "GET", `/agent-sessions/${created.id}`)).json()).toMatchObject({ id: created.id, model: "claude-opus-5-5" });
  });

  it("a session starts from a repo, which the session list then shows; a bundle and an agent with no headless runs are refused", async () => {
    const { token } = await setUp("USER_HEADLESS_REPO");
    const repo = "https://example.com/team/app.git";
    const created = await call(token, "POST", "/agent-sessions", { machine: "dev", repo });
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };
    const listed = (await (await call(token, "GET", "/machines/dev/sessions")).json()) as { id: string; repo: string | null }[];
    expect(listed.find((session) => session.id === id)).toMatchObject({ repo });

    const bundle = await call(token, "POST", "/agent-sessions", { machine: "dev", bundle: "AAAA", base_sha: "a".repeat(40) });
    expect(bundle.status).toBe(409);
    const codex = await call(token, "POST", "/agent-sessions", { machine: "dev", agent: "codex" });
    expect(codex.status).toBe(409);
    expect(await codex.json()).toMatchObject({ error: expect.stringContaining("no headless runs") });
  });

  it("GET /machines/:id/sessions answers the contract's shape for every session, with repo null for one with no repo", async () => {
    const { token } = await setUp("USER_SESSION_LIST");
    await call(token, "POST", "/agent-sessions", { machine: "dev" });
    await call(token, "POST", "/agent-sessions", { machine: "dev", repo: "https://example.com/team/app.git" });
    const res = await call(token, "GET", "/machines/dev/sessions");
    expect(res.status).toBe(200);
    const listed = (await res.json()) as { id: string; repo: string | null; agent: string; policy: string; ended_at: string | null; created_at: string }[];
    expect(listed).toHaveLength(2);
    expect(listed.filter((session) => session.repo === null)).toHaveLength(1);
    expect(listed.filter((session) => session.repo === "https://example.com/team/app.git")).toHaveLength(1);
    for (const session of listed) expect(session).toMatchObject({ agent: "claude-code", policy: "ask", ended_at: null, created_at: expect.any(String) });
  });

  it("POST /agent-session/ssh: a provider with no ssh path answers 409 for the session, and an unknown session is not found", async () => {
    const { token } = await setUp("USER_SSH_ATTACH");
    const started = (await (await call(token, "POST", "/agent-session", { name: "dev", agent: "claude-code" })).json()) as { session: string };
    const publicKey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKey test";
    const attach = await call(token, "POST", "/agent-session/ssh", { name: "dev", session: started.session, publicKey });
    expect(attach.status).toBe(409);
    expect(await attach.json()).toMatchObject({ error: "e2b has no ssh path for this session" });
    const unknown = await call(token, "POST", "/agent-session/ssh", { name: "dev", session: "00000000-0000-4000-8000-000000000000", publicKey });
    expect(unknown.status).toBe(404);
    const malformed = await call(token, "POST", "/agent-session/ssh", { name: "dev", session: started.session });
    expect(malformed.status).toBe(400);
  });

  it("POST /agent-sessions/:id/model: an id the agent does not run is a 422; a valid one is what GET shows", async () => {
    const { token } = await setUp("USER_HEADLESS_MODEL");
    const { id } = (await (await call(token, "POST", "/agent-sessions", { machine: "dev" })).json()) as { id: string };
    expect((await call(token, "POST", `/agent-sessions/${id}/model`, { model: "gpt-6.1-terra" })).status).toBe(422);
    await expectStatus(call(token, "POST", `/agent-sessions/${id}/model`, { model: "claude-haiku-5-5" }), 204);
    expect(await (await call(token, "GET", `/agent-sessions/${id}`)).json()).toMatchObject({ model: "claude-haiku-5-5" });
  });

  it("cancel stops the running turn, which ends as cancelled and whose process is killed; the next turn may start", async () => {
    const { token, userId } = await setUp("USER_HEADLESS_CANCEL");
    const { id } = (await (await call(token, "POST", "/agent-sessions", { machine: "dev" })).json()) as { id: string };
    const first = await call(token, "POST", `/agent-sessions/${id}/turns`, { text: "print 2+2" });
    expect(first.status).toBe(202);
    const { turn } = (await first.json()) as { turn: string };
    await expectStatus(call(token, "POST", `/agent-sessions/${id}/cancel`), 204);
    expect(await turnState(userId, turn)).toBe("cancelled");
    expect(fake.commands.some((c) => c.includes("kill -TERM") && c.includes("4242"))).toBe(true);
    expect((await call(token, "POST", `/agent-sessions/${id}/turns`, { text: "again" })).status).toBe(202);
  });

  it("end cancels the turn, reads the login back and marks the session ended: no turn is taken and GET is a 409", async () => {
    const { token } = await setUp("USER_HEADLESS_END");
    const { id } = (await (await call(token, "POST", "/agent-sessions", { machine: "dev" })).json()) as { id: string };
    const first = await call(token, "POST", `/agent-sessions/${id}/turns`, { text: "print 2+2" });
    expect(first.status).toBe(202);
    await expectStatus(call(token, "POST", `/agent-sessions/${id}/end`), 204);
    expect((await call(token, "POST", `/agent-sessions/${id}/turns`, { text: "more" })).status).toBe(409);
    expect((await call(token, "GET", `/agent-sessions/${id}`)).status).toBe(409);
  });
});
