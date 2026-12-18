import { test } from "node:test";
import assert from "node:assert/strict";
import { Config } from "../config.ts";
import { createMachine, ConflictError, ensureToolIdentity, setToolEnabled } from "../storage/store.ts";
import { tempDb } from "../test-db.ts";
import { boxTools, boxToolsReport, ComposioHeadersError, toolkitsOf, type ComposioSettings } from "./box.ts";
import type { McpEndpoint, ToolRouter, ToolSession } from "./port.ts";

const SANDBOX = { provider: "e2b", cpu: 2, memory_gib: 4, timeout_minutes: 10, image: null, connection: null } as const;
const API = "https://backend.composio.dev";

/** The settings a test names: a one-hour estimate with a five-minute margin. Tools are enabled per person, not here. */
const settings = (): ComposioSettings => Config.parse({ composio: { sessionLifetimeSeconds: 3600, renewMarginSeconds: 300 } }).composio;

interface FakeRouter extends ToolRouter {
  readonly creates: { userId: string; toolkits: readonly string[]; mcp: boolean; directTools: boolean }[];
  readonly resumes: string[];
  readonly connected: Set<string>;
  /** Session ids Composio no longer has. */
  readonly gone: Set<string>;
  /** Makes the next session's endpoint come back with no headers. */
  headersless: boolean;
  /** The MCP origin Composio gives sessions (a different origin from the API's is the case the headers check names). */
  mcpBase: string;
}

/** An in-memory tool router: sessions are numbered, and their headers carry the session's own credential. */
function fakeRouter(): FakeRouter {
  const router: FakeRouter = {
    async toolkitExists(slug) { return slug !== "unknown-toolkit"; },
    async catalog() { return []; },
    async connectedToolkits() { return [...router.connected]; },
    creates: [], resumes: [], connected: new Set(["gmail"]), gone: new Set(), headersless: false, mcpBase: API,
    async create(userId, options) {
      router.creates.push({ userId, toolkits: options.toolkits, mcp: options.mcp, directTools: options.directTools });
      return session(`s-${router.creates.length}`);
    },
    async resume(id) {
      router.resumes.push(id);
      if (router.gone.has(id)) throw new Error(`no session ${id}`);
      return session(id);
    },
  };
  const session = (id: string): ToolSession => {
    const mcp: McpEndpoint = {
      url: `${router.mcpBase}/tool_router/${id}/mcp`,
      headers: router.headersless ? {} : { Authorization: `Bearer ${id}-credential` },
    };
    return {
      id,
      mcp,
      async connections(toolkits) {
        return Object.fromEntries(toolkits.map((t) => [t, router.connected.has(t)]));
      },
      async connectLink(toolkit) {
        return `https://connect.example/${toolkit}`;
      },
    };
  };
  return router;
}

/** One user with the default tool enabled, and one machine of theirs. */
function setup(t: { after: (fn: () => void) => void }) {
  const db = tempDb();
  t.after(db.close);
  const { user } = db;
  ensureToolIdentity(db, user);
  setToolEnabled(db, user, "gmail", true);
  const machine = createMachine(db, user, "dev", SANDBOX).machine;
  return { db, user, machine };
}

test("session create: one Composio session per box, for the Composio user id (not ours), with its MCP endpoint and the estimated end stored on the machine", async (t) => {
  const { db, user, machine } = setup(t);
  const router = fakeRouter();
  const now = new Date("2030-01-01T00:00:00.000Z");
  const server = await boxTools({ db, router, settings: settings(), user, machine, agentTakesTools: true, agentLabel: "Claude Code", now });
  assert.deepEqual(server, { name: "composio", url: `${API}/tool_router/s-1/mcp`, headers: { Authorization: "Bearer s-1-credential" } });
  assert.equal(router.creates.length, 1);
  assert.deepEqual(router.creates[0]!.toolkits, ["gmail"], "the toolkits are the enabled tools' slugs");
  assert.equal(router.creates[0]!.mcp, true);
  assert.equal(router.creates[0]!.directTools, false, "the default preset is the meta tools");
  assert.notEqual(router.creates[0]!.userId, user, "Composio sees its own user id, never ours");
  const stored = db.query("SELECT composio_session_id, composio_mcp_url, composio_expires_at FROM machines WHERE id = ?", [machine.id]) as {
    composio_session_id: string; composio_mcp_url: string; composio_expires_at: string;
  }[];
  assert.deepEqual({ ...stored[0] }, { composio_session_id: "s-1", composio_mcp_url: `${API}/tool_router/s-1/mcp`, composio_expires_at: "2030-01-01T01:00:00.000Z" });
});

test("empty headers: the session is refused and names both origins; no unauthenticated entry is written", async (t) => {
  const { db, user, machine } = setup(t);
  const router = fakeRouter();
  router.mcpBase = "https://mcp.composio.example";
  router.headersless = true;
  await assert.rejects(
    boxTools({ db, router, settings: settings(), user, machine, agentTakesTools: true, agentLabel: "Claude Code" }),
    (err: unknown) => err instanceof ComposioHeadersError
      && /https:\/\/mcp\.composio\.example/.test(String(err))
      && /https:\/\/backend\.composio\.dev/.test(String(err))
      && !/credential-|Bearer/.test(String(err)),
  );
  const stored = db.query("SELECT composio_session_id FROM machines WHERE id = ?", [machine.id]) as { composio_session_id: string | null }[];
  assert.equal(stored[0]!.composio_session_id, null, "nothing is stored for a session that gave no credential");
});

test("an enabled tool the person has not connected is left out: the box gets the connected ones, and the launch names the rest", async (t) => {
  const { db, user, machine } = setup(t);
  const router = fakeRouter();
  router.connected.delete("gmail");
  const report = await boxToolsReport({ db, router, settings: settings(), user, machine, agentTakesTools: true, agentLabel: "Claude Code" });
  assert.deepEqual(report.unconnected, ["gmail"]);
  assert.equal(report.entry, null, "no connected tool, so no MCP entry");
  assert.deepEqual(router.creates, [], "no session is created for tools nobody connected");
});

test("once the tool is connected, the box gets its MCP entry on the session that is made for it", async (t) => {
  const { db, user, machine } = setup(t);
  const router = fakeRouter();
  router.connected.delete("gmail");
  assert.equal(await boxTools({ db, router, settings: settings(), user, machine, agentTakesTools: true, agentLabel: "Claude Code" }), null);
  router.connected.add("gmail");
  const ok = await boxTools({ db, router, settings: settings(), user, machine, agentTakesTools: true, agentLabel: "Claude Code" });
  assert.equal(ok?.url, `${API}/tool_router/s-1/mcp`, "the session is made once the tool is connected");
});

test("a connected tool and an unconnected one: the session holds only the connected tool", async (t) => {
  const { db, user, machine } = setup(t);
  const router = fakeRouter();
  setToolEnabled(db, user, "slack", true);
  const report = await boxToolsReport({ db, router, settings: settings(), user, machine, agentTakesTools: true, agentLabel: "Claude Code" });
  assert.deepEqual(report.unconnected, ["slack"]);
  assert.ok(report.entry, "gmail is connected, so the box gets its MCP entry");
  assert.deepEqual(router.creates.at(-1)?.toolkits, ["gmail"], "the session is for the connected toolkit only");
});

test("resume after expiry: a session past its renewal margin is replaced, and the box gets the new endpoint", async (t) => {
  const { db, user, machine } = setup(t);
  const router = fakeRouter();
  const start = new Date("2030-01-01T00:00:00.000Z");
  const first = await boxTools({ db, router, settings: settings(), user, machine, agentTakesTools: true, agentLabel: "Claude Code", now: start });
  assert.equal(first?.headers.Authorization, "Bearer s-1-credential");

  // Before the renewal margin (the estimated end is one hour, the margin five minutes): the stored session is resumed, not replaced.
  const soon = new Date(start.getTime() + 50 * 60 * 1000);
  const resumed = await boxTools({ db, router, settings: settings(), user, machine, agentTakesTools: true, agentLabel: "Claude Code", now: soon });
  assert.equal(resumed?.headers.Authorization, "Bearer s-1-credential");
  assert.deepEqual(router.resumes, ["s-1"]);
  assert.equal(router.creates.length, 1);

  // Past it: a new session is created, its endpoint and headers replace the box's, and the stored end moves on.
  const expired = new Date(start.getTime() + 2 * 60 * 60 * 1000);
  const renewed = await boxTools({ db, router, settings: settings(), user, machine, agentTakesTools: true, agentLabel: "Claude Code", now: expired });
  assert.deepEqual(renewed, { name: "composio", url: `${API}/tool_router/s-2/mcp`, headers: { Authorization: "Bearer s-2-credential" } });
  assert.equal(router.creates.length, 2);
  const stored = db.query("SELECT composio_session_id FROM machines WHERE id = ?", [machine.id]) as { composio_session_id: string }[];
  assert.equal(stored[0]!.composio_session_id, "s-2");
});

test("resume after the session is gone at Composio: a new one is created in its place", async (t) => {
  const { db, user, machine } = setup(t);
  const router = fakeRouter();
  const start = new Date("2030-01-01T00:00:00.000Z");
  await boxTools({ db, router, settings: settings(), user, machine, agentTakesTools: true, agentLabel: "Claude Code", now: start });
  router.gone.add("s-1");
  const again = await boxTools({ db, router, settings: settings(), user, machine, agentTakesTools: true, agentLabel: "Claude Code", now: new Date(start.getTime() + 60_000) });
  assert.equal(again?.url, `${API}/tool_router/s-2/mcp`);
  assert.deepEqual(router.resumes, ["s-1"]);
});

test("a change to the enabled tools makes a new session, since a session's toolkits are fixed when it is made", async (t) => {
  const { db, user, machine } = setup(t);
  const router = fakeRouter();
  const start = new Date("2030-01-01T00:00:00.000Z");
  await boxTools({ db, router, settings: settings(), user, machine, agentTakesTools: true, agentLabel: "Claude Code", now: start });
  setToolEnabled(db, user, "slack", true);
  router.connected.add("gmail");
  router.connected.add("slack");
  const next = await boxTools({ db, router, settings: settings(), user, machine, agentTakesTools: true, agentLabel: "Claude Code", now: start });
  assert.deepEqual(router.creates[1]!.toolkits, ["gmail", "slack"]);
  assert.equal(next?.url, `${API}/tool_router/s-2/mcp`);
});

test("no enabled tools: no session is made and no MCP entry is written", async (t) => {
  const { db, user, machine } = setup(t);
  setToolEnabled(db, user, "gmail", false);
  const router = fakeRouter();
  assert.equal(await boxTools({ db, router, settings: settings(), user, machine, agentTakesTools: true, agentLabel: "Claude Code" }), null);
  assert.equal(router.creates.length, 0);
});

test("tools enabled without a Composio key say so", async (t) => {
  const { db, user, machine } = setup(t);
  await assert.rejects(
    boxTools({ db, router: null, settings: settings(), user, machine, agentTakesTools: true, agentLabel: "Claude Code" }),
    /COMPOSIO_API_KEY/,
  );
});

test("an agent that takes no tools starts without the enabled ones: no session is made, and the launch says which were left out", async (t) => {
  const { db, user, machine } = setup(t);
  const router = fakeRouter();
  const report = await boxToolsReport({ db, router, settings: settings(), user, machine, agentTakesTools: false, agentLabel: "Grok" });
  assert.equal(report.entry, null);
  assert.deepEqual(report.withheld, ["gmail"]);
  assert.equal(report.withheldNotice, "gmail: Grok takes no tools from agentbase yet, so this session starts without it");
  assert.equal(router.creates.length, 0);
});

test("an agent that takes no tools starts without a Composio key too, since it never reaches Composio", async (t) => {
  const { db, user, machine } = setup(t);
  const report = await boxToolsReport({ db, router: null, settings: settings(), user, machine, agentTakesTools: false, agentLabel: "Grok" });
  assert.deepEqual(report.withheld, ["gmail"]);
});

test("a tool is a Composio slug: enabled slugs are sorted and unique, and a slug that is not well formed is refused, not sent", () => {
  assert.deepEqual(toolkitsOf(["slack", "gmail", "slack"]), ["gmail", "slack"]);
  assert.throws(() => toolkitsOf(["Not A Slug"]), /toolkit slug/);
});
