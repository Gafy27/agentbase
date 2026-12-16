import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Config } from "../config.ts";
import type { MachineRow } from "../storage/entities.ts";
import { fakeSandbox } from "../session/fake-sandbox.ts";
import {
  createMachine, enabledToolIds, ensureToolIdentity, markPaired, requestToolSync, setMachinePaused, setMachineRunning, setToolEnabled, toolSyncOf, machineToolSession,
} from "../storage/store.ts";
import { tempDb } from "../test-db.ts";
import type { McpEndpoint, ToolRouter, ToolSession } from "./port.ts";
import { sweepOnce, type SweepDeps } from "./sweep.ts";

const SANDBOX = { provider: "e2b", cpu: 2, memory_gib: 4, timeout_minutes: 10, image: null, connection: null } as const;
const config = (overrides: Record<string, number> = {}) => Config.parse({ composio: { sessionLifetimeSeconds: 3600, renewMarginSeconds: 300, ...overrides } });
const CLAUDE_FILE = ".claude/.claude.json";
const HOUR = 3_600_000;

/** A router whose connected set the test sets; each created session's credential is its id. */
function fakeRouter(connected: string[] = ["gmail"]) {
  let n = 0;
  const sessions = new Map<string, ToolSession>();
  const session = (id: string): ToolSession => {
    const mcp: McpEndpoint = { url: `https://backend.test/tool_router/${id}/mcp`, headers: { Authorization: `Bearer ${id}-credential` } };
    return { id, mcp, async connections() { return {}; }, async connectLink() { return "https://connect.test"; } };
  };
  const router: ToolRouter & { creates: number; connected: string[] } = {
    creates: 0,
    connected: [...connected],
    async toolkitExists() { return true; },
    async catalog() { return []; },
    async connectedToolkits() { return [...router.connected]; },
    async create() {
      router.creates += 1;
      const s = session(`s-${n += 1}`);
      sessions.set(s.id, s);
      return s;
    },
    async resume(id) {
      const s = sessions.get(id);
      if (!s) throw new Error("no such session");
      return s;
    },
  };
  return router;
}

/** A user with a running machine paired with T3 and one sandbox whose commands run in a temp HOME. Counts each command the sweep sends. */
function setup(t: { after: (fn: () => void) => void }, enabled: string[] = ["gmail"]) {
  const db = tempDb();
  t.after(db.close);
  const { user } = db;
  ensureToolIdentity(db, user);
  for (const tool of enabled) setToolEnabled(db, user, tool, true);
  createMachine(db, user, "dev", SANDBOX);
  setMachineRunning(db, user, "dev", "sbx-1");
  markPaired(db, user, "dev", "t3");
  const home = mkdtempSync(join(tmpdir(), "tool-sweep-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, ".claude"), { recursive: true });
  const box = fakeSandbox("pty", { home });
  const router = fakeRouter();
  // the Composio user ids the router was asked about: never the agentbase user id
  const asked: string[] = [];
  const connectedToolkits = router.connectedToolkits.bind(router);
  router.connectedToolkits = async (id: string) => {
    asked.push(id);
    return connectedToolkits(id);
  };
  const sent = { count: 0 };
  const deps = (cfg = config()): SweepDeps => ({
    db,
    router,
    composio: cfg.composio,
    runner: () => async (command: string) => {
      sent.count += 1;
      return box.adapter.run("sbx-1", command) as Promise<string>;
    },
  });
  const machine = (): MachineRow => db.query("SELECT * FROM machines WHERE name = 'dev'")[0] as unknown as MachineRow;
  return { db, user, home, box, router, sent, asked, deps, machine };
}

const logs = () => {
  const lines: string[] = [];
  return { lines, log: (line: string) => void lines.push(line) };
};

const claudeEntry = (home: string) => {
  try {
    return (JSON.parse(readFileSync(join(home, CLAUDE_FILE), "utf8")) as { mcpServers?: { composio?: { headers: { Authorization: string } } } }).mcpServers?.composio;
  } catch {
    return undefined;
  }
};

test("a machine with no session yet is synced once, when a tool is enabled and connected; a fresh session is then left alone", async (t) => {
  const env = setup(t);
  const now = Date.now();
  const { log, lines } = logs();
  await sweepOnce(env.deps(), now, log);
  assert.ok(env.asked.length > 0);
  assert.ok(env.asked.every((id) => id !== env.user), "Composio is asked by the person's Composio identity, not the agentbase user id");
  assert.equal(claudeEntry(env.home)?.headers.Authorization, "Bearer s-1-credential", "the entry is in the agent's home");
  assert.equal(toolSyncOf(env.db, env.user, env.machine().id).placed, true);
  const sent = env.sent.count;
  await sweepOnce(env.deps(), now + 60_000, log);
  assert.equal(env.sent.count, sent, "a fresh session with nothing changed makes no call to the machine");
  assert.deepEqual(lines, [], "nothing logged for a clean pass");
});

test("inside the renewal margin the session is renewed and the entry rewritten, with no request reaching the server", async (t) => {
  const env = setup(t);
  const start = Date.now();
  await sweepOnce(env.deps(), start, logs().log);
  // the session's estimated end is one hour from its creation: inside the five-minute margin from then on
  const inside = start + HOUR - 200_000;
  await sweepOnce(env.deps(), inside, logs().log);
  assert.equal(env.router.creates, 2, "a new session replaces the one inside the margin");
  assert.equal(claudeEntry(env.home)?.headers.Authorization, "Bearer s-2-credential");
  assert.equal(machineToolSession(env.db, env.user, env.machine().id)?.session_id, "s-2");
});

test("a session still outside the margin is not renewed", async (t) => {
  const env = setup(t);
  const start = Date.now();
  await sweepOnce(env.deps(), start, logs().log);
  const sent = env.sent.count;
  await sweepOnce(env.deps(), start + HOUR - 3_600_000 / 2, logs().log);
  assert.equal(env.router.creates, 1);
  assert.equal(env.sent.count, sent);
});

test("a change to the enabled tools is due at once, and removing the tool removes the entry", async (t) => {
  const env = setup(t);
  const now = Date.now();
  await sweepOnce(env.deps(), now, logs().log);
  assert.ok(claudeEntry(env.home));
  setToolEnabled(env.db, env.user, "gmail", false);
  requestToolSync(env.db, env.user);
  assert.deepEqual(enabledToolIds(env.db, env.user), []);
  await sweepOnce(env.deps(), now + 1000, logs().log);
  assert.equal(claudeEntry(env.home), undefined, "the entry is removed on the next sweep");
  assert.equal(toolSyncOf(env.db, env.user, env.machine().id).placed, false);
});

test("a connection removed in Composio is found by the next pass, without a request", async (t) => {
  const env = setup(t);
  const now = Date.now();
  await sweepOnce(env.deps(), now, logs().log);
  env.router.connected = [];
  await sweepOnce(env.deps(), now + 1000, logs().log);
  assert.equal(claudeEntry(env.home), undefined);
});

test("a failed sync is recorded on the machine and waits for the backoff, which doubles per failure up to its cap", async (t) => {
  const env = setup(t);
  const now = Date.now();
  const cfg = config({ syncBackoffSeconds: 30, syncBackoffMaxSeconds: 60 });
  env.router.connectedToolkits = async () => { throw new Error("composio is down"); };
  // a change is what makes a sync due: with none, a machine is not looked at, so Composio being down is not noticed until one is
  requestToolSync(env.db, env.user);
  const { log, lines } = logs();
  await sweepOnce(env.deps(cfg), now, log);
  let state = toolSyncOf(env.db, env.user, env.machine().id);
  assert.equal(state.failures, 1);
  assert.equal(state.error, "composio is down");
  assert.equal(Date.parse(state.nextAt!) - now, 30_000);
  await sweepOnce(env.deps(cfg), now + 10_000, log);
  assert.equal(toolSyncOf(env.db, env.user, env.machine().id).failures, 1, "no try before the backoff ends");
  await sweepOnce(env.deps(cfg), now + 31_000, log);
  state = toolSyncOf(env.db, env.user, env.machine().id);
  assert.equal(state.failures, 2);
  assert.equal(Date.parse(state.nextAt!) - (now + 31_000), 60_000, "doubled, to the cap");
  await sweepOnce(env.deps(cfg), now + 100_000, log);
  assert.equal(Date.parse(toolSyncOf(env.db, env.user, env.machine().id).nextAt!) - (now + 100_000), 60_000, "held at the cap");
  assert.ok(lines.every((l) => /tool sync failed/.test(l)));
});

test("a paused machine is not looked at, even when a change is due", async (t) => {
  const env = setup(t);
  const now = Date.now();
  await sweepOnce(env.deps(), now, logs().log);
  setMachinePaused(env.db, env.user, "dev");
  requestToolSync(env.db, env.user);
  setToolEnabled(env.db, env.user, "gmail", false);
  const sent = env.sent.count;
  await sweepOnce(env.deps(), now + 1000, logs().log);
  assert.equal(env.sent.count, sent, "no call to a paused machine");
  assert.ok(claudeEntry(env.home), "its entry is left as it was until it runs again");
});

test("a restart resumes from the database: a due change set before the restart is synced by the new process", async (t) => {
  const env = setup(t);
  const now = Date.now();
  await sweepOnce(env.deps(), now, logs().log);
  setToolEnabled(env.db, env.user, "gmail", false);
  requestToolSync(env.db, env.user);
  // a new process: nothing from the old one is in memory
  const restarted = env.deps();
  await sweepOnce(restarted, now + 1000, logs().log);
  assert.equal(claudeEntry(env.home), undefined, "the change recorded before the restart was carried out");
});

test("a conflict the sweep reported is not retried until something changes: the person's entry is not overwritten", async (t) => {
  const env = setup(t);
  const now = Date.now();
  await sweepOnce(env.deps(), now, logs().log);
  writeFileSync(join(env.home, CLAUDE_FILE), JSON.stringify({ mcpServers: { composio: { type: "http", url: "https://mine", headers: {} } } }));
  // the hand edit is found by the next sync, which a change makes due: the sweep does not read the sandbox just to look
  requestToolSync(env.db, env.user);
  const { log, lines } = logs();
  await sweepOnce(env.deps(), now + 1000, log);
  assert.match(toolSyncOf(env.db, env.user, env.machine().id).error ?? "", /changed outside agentbase/);
  assert.equal(JSON.parse(readFileSync(join(env.home, CLAUDE_FILE), "utf8")).mcpServers.composio.url, "https://mine");
  const sent = env.sent.count;
  await sweepOnce(env.deps(), now + 2000, log);
  assert.equal(env.sent.count, sent, "not retried on each pass");
  assert.equal(lines.length, 1, "logged once");
});

test("a sweep never throws: a sandbox that fails is recorded on the machine", async (t) => {
  const env = setup(t);
  const deps = env.deps();
  const failing: SweepDeps = { ...deps, runner: () => async () => { throw new Error("sandbox unreachable"); } };
  const { log, lines } = logs();
  await sweepOnce(failing, Date.now(), log);
  assert.equal(toolSyncOf(env.db, env.user, env.machine().id).error, "sandbox unreachable");
  assert.equal(lines.length, 1);
});

test("the sync log and the record hold no credential", async (t) => {
  const env = setup(t);
  const { log, lines } = logs();
  const failing: SweepDeps = { ...env.deps(), runner: () => async () => { throw new Error("boom"); } };
  await sweepOnce(failing, Date.now(), log);
  await sweepOnce(env.deps(), Date.now() + 1000, log);
  const everything = `${lines.join("\n")}\n${JSON.stringify(toolSyncOf(env.db, env.user, env.machine().id))}`;
  assert.doesNotMatch(everything, /credential|Bearer/);
});
