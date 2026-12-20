// P5.1: the terminal relay. E2B is replaced by a fake that records each pty: its writes, resizes, and whether it was closed. The tests
// show what the Worker and the User object do with a socket, not what E2B answers. The live check is test/live.
import { SELF, env, fetchMock, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { userObject } from "../src/access";
import type { PtySize } from "../src/e2b";
import { loadSettings, vaultKeyring } from "../src/settings";
import { sealColumn } from "../src/vault";

interface FakePty {
  size: PtySize;
  onData: (chunk: Uint8Array) => void;
  writes: string[];
  resizes: PtySize[];
  closed: boolean;
  end: () => void;
  exited: Promise<void>;
}

type Listed = { id: string; state: "running" | "paused"; metadata: Record<string, string> };

// The fake E2B. `calls` is what the Worker asked for, in order; `ptys` is every pty opened; `failOpen` makes the next pty fail.
const fake = vi.hoisted(() => {
  const sandboxes = new Map<string, Listed>();
  const calls: string[] = [];
  const ptys: FakePty[] = [];
  let seq = 0;
  const state = { failOpen: undefined as Error | undefined };
  const driver = {
    timeout: { min: 1, max: 1440 },
    sizes: { fixed: true },
    async create(_key: string, options: { metadata: Record<string, string> }) {
      calls.push("create");
      const id = `sbx_${++seq}`;
      sandboxes.set(id, { id, state: "running", metadata: options.metadata });
      return id;
    },
    async pause(_key: string, id: string) {
      calls.push("pause");
      sandboxes.get(id)!.state = "paused";
    },
    async resume(_key: string, id: string) {
      calls.push("resume");
      sandboxes.get(id)!.state = "running";
    },
    async destroy(_key: string, id: string) {
      calls.push("destroy");
      sandboxes.delete(id);
    },
    async list(_key: string) {
      calls.push("list");
      return [...sandboxes.values()];
    },
    async run(_key: string, id: string) {
      calls.push("run");
      sandboxes.get(id)!.state = "running";
      return "ok\n";
    },
    async openPty(_key: string, _id: string, _minutes: number, size: PtySize, onData: (chunk: Uint8Array) => void) {
      calls.push("openPty");
      if (state.failOpen) throw state.failOpen;
      let end = () => {};
      const exited = new Promise<void>((resolve) => (end = resolve));
      const pty: FakePty = { size, onData, writes: [], resizes: [], closed: false, end, exited };
      ptys.push(pty);
      return {
        write: async (data: Uint8Array) => void pty.writes.push(new TextDecoder().decode(data)),
        resize: async (next: PtySize) => void pty.resizes.push(next),
        close: async () => {
          pty.closed = true;
          end();
        },
        exited,
      };
    },
    isGone: (err: unknown) => err instanceof Error && err.name === "SandboxNotFoundError",
  };
  return { sandboxes, calls, ptys, state, driver };
});

vi.mock("../src/e2b", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/e2b")>()),
  e2b: fake.driver,
}));

const ORIGIN = "http://localhost:8787";
const WORKOS = "https://api.workos.com";
const VERIFIER = "v".repeat(43);
const E2B_KEY = "e2b_NOTAREALKEY_0123456789abcdef0123456789";
const SESSION = "11111111-2222-4333-8444-555555555555";

beforeEach(() => {
  fetchMock.activate();
  fetchMock.disableNetConnect();
  fake.sandboxes.clear();
  fake.calls.length = 0;
  fake.ptys.length = 0;
  fake.state.failOpen = undefined;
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

/** Saves an E2B key straight into the user's object, sealed the way POST /providers seals it. */
async function saveKey(user: string): Promise<void> {
  const sealed = sealColumn(vaultKeyring(loadSettings(env)), E2B_KEY);
  await runInDurableObject(userObject(env, user), (_instance, state) => {
    state.storage.sql.exec(
      "INSERT INTO sandbox_connections (user_id, provider, name, sealed, key_id) VALUES (?, 'e2b', 'default', ?, ?)",
      user,
      new Uint8Array(sealed.sealed),
      sealed.key_id,
    );
  });
}

/** A machine with a running sandbox and one session on it, in the user's object. */
async function machineWithSession(user: string, name = "dev", session = SESSION): Promise<string> {
  const token = await signIn(user);
  await saveKey(user);
  const created = (await (await call(token, "POST", "/machines", { provider: "e2b", name })).json()) as { id: string };
  await call(token, "POST", `/machines/${name}/resume`);
  await runInDurableObject(userObject(env, user), (_instance, state) => {
    state.storage.sql.exec(
      "INSERT INTO agent_sessions (id, user_id, machine_id, agent) VALUES (?, ?, ?, 'claude')",
      session,
      user,
      created.id,
    );
  });
  return token;
}

/**
 * Runs a pty's callback inside the user's object. E2B's stream calls them from the object's own I/O, so a test does the same.
 * Calling them from outside sees no sockets.
 */
function fromPty(user: string, fn: () => void): Promise<void> {
  return runInDurableObject(userObject(env, user), () => fn());
}

/** Waits until the object holds this many sockets, so a close the client sent has reached it. */
function waitForSockets(user: string, count: number): Promise<void> {
  return vi.waitFor(async () => {
    const open = await runInDurableObject(userObject(env, user), (_instance, state) => state.getWebSockets().length);
    expect(open).toBe(count);
  });
}

interface Client {
  res: Response;
  /** Only a 101 has a socket. */
  ws?: WebSocket;
  messages: (string | ArrayBuffer)[];
  closes: { code: number; reason: string }[];
}

/** Opens a terminal websocket the way the CLI does: the same query, a bearer token and the upgrade header. */
async function connect(token: string, name = "dev", session = SESSION, cols = 80, rows = 24): Promise<Client> {
  const query = new URLSearchParams({ name, session, cols: String(cols), rows: String(rows) });
  const res = await SELF.fetch(`${ORIGIN}/agent-session/terminal?${query}`, {
    headers: { authorization: `Bearer ${token}`, upgrade: "websocket" },
  });
  const client: Client = { res, messages: [], closes: [] };
  const ws = res.webSocket;
  if (!ws) return client;
  ws.accept();
  client.ws = ws;
  ws.addEventListener("message", (event) => client.messages.push(event.data as string | ArrayBuffer));
  ws.addEventListener("close", (event) => client.closes.push({ code: event.code, reason: event.reason }));
  return client;
}

describe("terminal relay", () => {
  it("input goes to the pty, its output comes back, and a resize resizes it", async () => {
    const token = await machineWithSession("USER_RELAY");
    const client = await connect(token, "dev", SESSION, 80, 24);
    expect(client.res.status).toBe(101);
    await vi.waitFor(() => expect(fake.ptys).toHaveLength(1));
    const pty = fake.ptys[0];
    expect(pty.size).toEqual({ cols: 80, rows: 24 });
    await vi.waitFor(() => expect(pty.writes).toEqual([`tmux attach -t ${SESSION}\n`]));

    client.ws!.send(new TextEncoder().encode("ls\n"));
    await vi.waitFor(() => expect(pty.writes).toContain("ls\n"));

    await fromPty("USER_RELAY", () => pty.onData(new TextEncoder().encode("file.txt\n")));
    await vi.waitFor(() => expect(client.messages).toHaveLength(1));
    expect(new TextDecoder().decode(client.messages[0] as ArrayBuffer)).toBe("file.txt\n");

    client.ws!.send(JSON.stringify({ type: "resize", cols: 100, rows: 30 }));
    await vi.waitFor(() => expect(pty.resizes).toEqual([{ cols: 100, rows: 30 }]));
  });

  it("two clients on one session share its pty: each gets the output", async () => {
    const token = await machineWithSession("USER_TWO");
    const first = await connect(token);
    const second = await connect(token);
    await vi.waitFor(() => expect(fake.ptys).toHaveLength(1));
    await fromPty("USER_TWO", () => fake.ptys[0].onData(new TextEncoder().encode("hi")));
    await vi.waitFor(() => {
      expect(first.messages).toHaveLength(1);
      expect(second.messages).toHaveLength(1);
    });
    expect(fake.ptys).toHaveLength(1);
  });

  it("a client that leaves keeps the pty, and a reconnect in time gets the same one", async () => {
    const token = await machineWithSession("USER_KEEP");
    const first = await connect(token);
    await vi.waitFor(() => expect(fake.ptys).toHaveLength(1));
    first.ws!.close(1000, "bye");
    await waitForSockets("USER_KEEP", 0);

    await runDurableObjectAlarm(userObject(env, "USER_KEEP"));
    expect(fake.ptys[0].closed).toBe(false);

    await connect(token);
    await vi.waitFor(() => expect(fake.ptys[0].writes.length).toBeGreaterThan(0));
    expect(fake.ptys).toHaveLength(1);
  });

  it("after the keep period the pty closes, and a later reconnect opens a new one that runs tmux attach", async () => {
    const token = await machineWithSession("USER_LATER");
    const first = await connect(token);
    await vi.waitFor(() => expect(fake.ptys).toHaveLength(1));
    first.ws!.close(1000, "bye");
    await waitForSockets("USER_LATER", 0);

    const later = Date.now() + 61_000;
    vi.spyOn(Date, "now").mockReturnValue(later);
    await runDurableObjectAlarm(userObject(env, "USER_LATER"));
    expect(fake.ptys[0].closed).toBe(true);

    await connect(token);
    await vi.waitFor(() => expect(fake.ptys).toHaveLength(2));
    await vi.waitFor(() => expect(fake.ptys[1].writes).toEqual([`tmux attach -t ${SESSION}\n`]));
  });

  it("a user at the open-terminal quota is refused a terminal on another session, but a session that has one still reconnects", async () => {
    const limit = loadSettings(env).QUOTA_OPEN_TERMINALS;
    const token = await machineWithSession("USER_TERMINALS");
    const sessions = [SESSION, ...Array.from({ length: limit }, () => crypto.randomUUID())];
    await runInDurableObject(userObject(env, "USER_TERMINALS"), (_instance, state) => {
      const [{ id: machine }] = state.storage.sql.exec("SELECT id FROM machines").toArray();
      for (const session of sessions.slice(1)) {
        state.storage.sql.exec("INSERT INTO agent_sessions (id, user_id, machine_id, agent) VALUES (?, ?, ?, 'claude')", session, "USER_TERMINALS", machine);
      }
    });

    for (const session of sessions.slice(0, limit)) expect((await connect(token, "dev", session)).res.status).toBe(101);
    await vi.waitFor(() => expect(fake.ptys).toHaveLength(limit));

    const over = await connect(token, "dev", sessions[limit]);
    expect(over.res.status).toBe(429);
    expect(await over.res.json()).toMatchObject({ error: "quota", quota: "open_terminals", limit });
    expect(fake.ptys).toHaveLength(limit);

    // The pty a session holds is shared, so a second client on it is not a new terminal.
    expect((await connect(token, "dev", sessions[0])).res.status).toBe(101);
    expect(fake.ptys).toHaveLength(limit);
  });

  it("a paused sandbox is resumed before its pty opens", async () => {
    const token = await machineWithSession("USER_PAUSED");
    const machine = (await (await call(token, "GET", "/machines")).json()) as { name: string }[];
    await call(token, "POST", `/machines/${machine[0].name}/pause`);
    fake.calls.length = 0;

    await connect(token);
    await vi.waitFor(() => expect(fake.calls).toContain("openPty"));
    expect(fake.calls.indexOf("resume")).toBeLessThan(fake.calls.indexOf("openPty"));
  });

  it("a sandbox the provider no longer has closes the socket with 4410", async () => {
    const token = await machineWithSession("USER_GONE");
    fake.state.failOpen = Object.assign(new Error("gone"), { name: "SandboxNotFoundError" });
    const client = await connect(token);
    await vi.waitFor(() => expect(client.closes).toEqual([{ code: 4410, reason: "the sandbox is gone: start a new session" }]));
  });

  it("the shell ending closes every client with 1000", async () => {
    const token = await machineWithSession("USER_END");
    const first = await connect(token);
    const second = await connect(token);
    await vi.waitFor(() => expect(fake.ptys).toHaveLength(1));
    await fromPty("USER_END", () => fake.ptys[0].end());
    await vi.waitFor(() => {
      expect(first.closes).toEqual([{ code: 1000, reason: "the session ended" }]);
      expect(second.closes).toEqual([{ code: 1000, reason: "the session ended" }]);
    });
  });

  it("a request without the upgrade header is 426", async () => {
    const token = await machineWithSession("USER_PLAIN");
    const query = new URLSearchParams({ name: "dev", session: SESSION, cols: "80", rows: "24" });
    const res = await SELF.fetch(`${ORIGIN}/agent-session/terminal?${query}`, { headers: { authorization: `Bearer ${token}` } });
    expect(res.status).toBe(426);
    expect(res.headers.get("x-request-id")).not.toBeNull();
  });

  it("another user's machine name, or a session not on that machine, is 404", async () => {
    const owner = await machineWithSession("USER_OWNER");
    expect(owner).toBeTruthy();
    const intruder = await signIn("USER_INTRUDER");
    expect((await connect(intruder)).res.status).toBe(404);

    const wrongSession = await connect(owner, "dev", "99999999-2222-4333-8444-555555555555");
    expect(wrongSession.res.status).toBe(404);
  });
});
