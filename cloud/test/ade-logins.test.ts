// The agents' logins on a machine with a service ADE (POST /machines/:id/install-ade, and a new login). The sandbox is an in-memory fake that
// records each command it is given and answers the login sync the way an empty sandbox does (src/ades/login-sync.ts). The install's exit status
// reads 0 (a finished install), and the flow's other calls are answered with nothing, so a pairing ends at the code it does not find: the
// tests look at the commands the sync ran, not at the link.
import { SELF, env, fetchMock, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { userObject } from "../src/access";
import { loadSettings, vaultKeyring } from "../src/settings";
import { sealColumn } from "../src/vault";

const fake = vi.hoisted(() => {
  const commands: string[] = [];
  const state = { failRead: false, seq: 0, sandboxes: new Set<string>() };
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
    async publishPort() {
      return "https://4321-sbx.example.test";
    },
    async run(_key: string, _id: string, command: string) {
      commands.push(command);
      if (state.failRead && command.includes("printf 'agentbase-ade-login ")) throw new Error("exec failed");
      // The sync's read: every agent has no login file and no record.
      if (command.includes("printf 'agentbase-ade-login ")) return ["claude-code", "codex", "grok"].map((name) => `agentbase-ade-login ${name} - -`).join("/echo agentbase-ade-login-done '?([\w-]+)'? (\w+) \|\|/gn");
      // The install's exit status: a finished install, so the flow goes on to the pairing.
      if (command.startsWith("cat '") && command.includes(".status' 2>/dev/null")) return "0";
      // The sync's write: each step is reported done, as the sandbox does when its file is still the one read.
      if (command.includes("agentbase-ade-login-done")) return [...command.matchAll(/echo agentbase-ade-login-done '?([\w-]+)'? (\w+) \|\|/g)].map((m) => `agentbase-ade-login-done ${m[1]} ${m[2]}`).join("\n");
      return "";
    },
    async start(_key: string, _id: string, command: string) {
      commands.push(command);
      return 4242;
    },
    isGone: () => false,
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
const DESKTOP = "0.1.12";

beforeEach(() => {
  fetchMock.activate();
  fetchMock.disableNetConnect();
  fetchMock.get("https://4321-sbx.example.test").intercept({ path: () => true }).reply(200, "ok").persist();
  fake.commands.length = 0;
  fake.state.failRead = false;
  fake.state.seq = 0;
  fake.state.sandboxes.clear();
});
afterEach(() => {
  fetchMock.deactivate();
  vi.restoreAllMocks();
});

async function signIn(user: string): Promise<string> {
  fetchMock
    .get(WORKOS)
    .intercept({ path: "/user_management/authenticate", method: "POST" })
    .reply(200, { user: { id: user, email: `${user.toLowerCase()}@example.test` }, access_token: "x" });
  const res = await SELF.fetch(`${ORIGIN}/auth/token`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code: "cli-code", code_verifier: VERIFIER, redirect_uri: "http://127.0.0.1:53123/callback" }),
  });
  return ((await res.json()) as { session: string }).session;
}

function call(token: string, method: string, path: string, body?: unknown) {
  return SELF.fetch(`${ORIGIN}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body !== undefined && { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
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

/** A user with an E2B key, a Claude login and a machine named dev. Returns the token and the user's id. */
async function setUp(user: string): Promise<{ token: string; userId: string }> {
  const token = await signIn(user);
  const userId = user;
  await saveE2BKey(userId);
  const saved = await call(token, "POST", "/subscriptions", { provider: "anthropic", credentials: CLAUDE_LOGIN });
  expect(saved.status).toBe(201);
  await saved.text();
  const machine = await call(token, "POST", "/machines", { name: "dev", provider: "e2b" });
  expect(machine.status).toBe(201);
  await machine.text();
  return { token, userId };
}

const placement = (login: string) => Buffer.from(login, "utf8").toString("base64");

describe("the agents' logins on a machine with a service ADE", () => {
  it("an install syncs the stored Claude login into the sandbox before the ADE is installed", async () => {
    const { token } = await setUp("USER_ADE_LOGINS");
    const res = await call(token, "POST", "/machines/dev/install-ade", { ade: "t3", desktop: DESKTOP });
    const text = await res.text();
    expect(text).not.toContain(CLAUDE_LOGIN);
    expect(text).not.toContain(placement(CLAUDE_LOGIN));
    // The first command is the sync's read, and the login is written in a later one, which is the write that places it.
    expect(fake.commands[0]).toContain("printf 'agentbase-ade-login ");
    const write = fake.commands.findIndex((c) => c.includes(placement(CLAUDE_LOGIN)));
    expect(write).toBeGreaterThan(0);
    expect(fake.commands[write]).toContain("agentbase-ade-login-done 'claude-code' place");
    // The login is in place before the install's command runs.
    const install = fake.commands.findIndex((c) => c.includes(".install-"));
    expect(install).toBeGreaterThan(write);
  });

  it("a failed sync does not stop the pairing: the ADE's own commands still run after it", async () => {
    const { token } = await setUp("USER_ADE_LOGIN_FAILS");
    fake.state.failRead = true;
    const logged: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      logged.push(args.join(" "));
    });
    const res = await call(token, "POST", "/machines/dev/install-ade", { ade: "t3", desktop: DESKTOP });
    const text = await res.text();
    // The sync logged the machine and its failure, and not a login.
    // The pairing then fails at its code, which the server logs as a 502: only the sync's own line is checked here.
    expect(logged.filter((line) => line.startsWith("machine dev"))).toEqual(["machine dev: ADE agent logins not synced: could not read the agent logins on the sandbox"]);
    expect(text).not.toContain(CLAUDE_LOGIN);
    // The flow went on past the sync: its commands ran, and no login was written.
    const afterSync = fake.commands.slice(1).filter((c) => !c.includes("agentbase-ade-login"));
    expect(afterSync.length).toBeGreaterThan(0);
    expect(fake.commands.some((c) => c.includes(placement(CLAUDE_LOGIN)))).toBe(false);
  });
});
