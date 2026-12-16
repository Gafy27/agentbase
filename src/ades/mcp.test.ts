import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Config } from "../config.ts";
import { claudeCode } from "../agents/claude-code/index.ts";
import { codex } from "../agents/codex/index.ts";
import { grok } from "../agents/grok/index.ts";
import { entryHash } from "../agents/home-mcp.ts";
import { boxToolsReport } from "../composio/box.ts";
import type { McpEndpoint, ToolRouter, ToolSession } from "../composio/port.ts";
import { fakeSandbox } from "../session/fake-sandbox.ts";
import { createMachine, ensureToolIdentity, setToolEnabled } from "../storage/store.ts";
import { tempDb } from "../test-db.ts";
import { decideHome, managedAgents, parseRead, readScript, redact, syncMachineTools, withMachineLock, type ManagedAgent } from "./mcp.ts";

const SANDBOX = { provider: "e2b", cpu: 2, memory_gib: 4, timeout_minutes: 10, image: null, connection: null } as const;
const settings = () => Config.parse({ composio: { sessionLifetimeSeconds: 3600, renewMarginSeconds: 300 } }).composio;
const claude = claudeCode as ManagedAgent;
const toml = codex as ManagedAgent;
const CLAUDE_FILE = ".claude/.claude.json";
const CODEX_FILE = ".codex/config.toml";

/** A router with a fresh session per create; the credential of each session is its id. */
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

/** A tool-enabled user with one machine, and a sandbox whose commands run for real in a temp HOME. */
function setup(t: { after: (fn: () => void) => void }, enabled: string[] = ["gmail"]) {
  const db = tempDb();
  t.after(db.close);
  const { user } = db;
  ensureToolIdentity(db, user);
  for (const tool of enabled) setToolEnabled(db, user, tool, true);
  const { machine } = createMachine(db, user, "dev", SANDBOX);
  const home = mkdtempSync(join(tmpdir(), "home-mcp-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, ".claude"), { recursive: true });
  mkdirSync(join(home, ".codex"), { recursive: true });
  const box = fakeSandbox("pty", { home });
  const run = (command: string) => box.adapter.run("sbx-1", command) as Promise<string>;
  return { db, user, machine, home, box, run, router: fakeRouter() };
}

const sync = (env: ReturnType<typeof setup>, extra: { now?: Date } = {}) => syncMachineTools({
  db: env.db, user: env.user, machine: env.machine, run: env.run, router: env.router, settings: settings(), fileMode: settings().homeFileMode, ...extra,
});

/** The file the agent reads, as a loose document: the entries are checked by the test that reads each one. */
type ClaudeDoc = { mcpServers?: Record<string, Record<string, unknown>>; [key: string]: unknown };
const claudeJson = (home: string): ClaudeDoc => JSON.parse(readFileSync(join(home, CLAUDE_FILE), "utf8"));
const headerOf = (entry: Record<string, unknown> | undefined) => (entry?.headers as { Authorization?: string } | undefined)?.Authorization;

test("the agents with a default-home MCP config are claude-code and codex; grok has none and says so", () => {
  assert.deepEqual(managedAgents([claudeCode, codex, grok]).map((a) => a.name), ["claude-code", "codex"]);
  assert.equal(grok.homeMcp, undefined);
});

test("decide: an absent connection removes only an entry agentbase placed", () => {
  const entry = { url: "https://a", headers: { Authorization: "Bearer a" } };
  const placed = JSON.stringify({ mcpServers: { composio: claude.homeMcp.entry(entry) } });
  const mark = entryHash(claude.homeMcp.entry(entry));
  assert.deepEqual(decideHome(claude, "composio", null, { file: null, mark: null }), { kind: "none" }, "no file: nothing");
  const removed = decideHome(claude, "composio", null, { file: placed, mark });
  assert.equal(removed.kind, "write");
  assert.equal(removed.kind === "write" && removed.mark, null, "the record goes with the entry");
  assert.equal(decideHome(claude, "composio", null, { file: placed, mark: null }).kind, "conflict", "an entry nobody recorded is left alone");
});

test("decide: a missing file gets the entry; the same entry only records itself; agentbase's own old entry is replaced", () => {
  const first = { url: "https://a", headers: { Authorization: "Bearer a" } };
  const second = { url: "https://a", headers: { Authorization: "Bearer b" } };
  const written = decideHome(claude, "composio", first, { file: null, mark: null });
  assert.equal(written.kind, "write");
  assert.equal(written.kind === "write" && written.expect, "none", "a write expects no file");
  const file = written.kind === "write" ? written.text : "";
  assert.equal(decideHome(claude, "composio", first, { file, mark: null }).kind, "mark", "the same entry, unrecorded: only the record");
  assert.equal(decideHome(claude, "composio", first, { file, mark: entryHash(claude.homeMcp.entry(first)) }).kind, "none");
  const replaced = decideHome(claude, "composio", second, { file, mark: entryHash(claude.homeMcp.entry(first)) });
  assert.equal(replaced.kind, "write", "a refreshed credential replaces agentbase's own entry");
});

test("decide: the agent changed the file, and the entry is still agentbase's: its change is kept and the entry is written", () => {
  const first = { url: "https://a", headers: { Authorization: "Bearer a" } };
  const second = { url: "https://a", headers: { Authorization: "Bearer b" } };
  const mark = entryHash(claude.homeMcp.entry(first));
  const placed = JSON.stringify({ mcpServers: { composio: claude.homeMcp.entry(first) }, numStartups: 4 });
  const step = decideHome(claude, "composio", second, { file: placed, mark });
  assert.equal(step.kind, "write");
  assert.equal(step.kind === "write" && JSON.parse(step.text).numStartups, 4, "the agent's own change survives the write");
});

test("decide: the entry was changed outside agentbase is left alone, and a file that does not parse is refused", () => {
  const first = { url: "https://a", headers: { Authorization: "Bearer a" } };
  const second = { url: "https://a", headers: { Authorization: "Bearer b" } };
  const person = JSON.stringify({ mcpServers: { composio: { type: "http", url: "https://mine", headers: {} } } });
  assert.equal(decideHome(claude, "composio", second, { file: person, mark: entryHash(claude.homeMcp.entry(first)) }).kind, "conflict", "both changed: not overwritten");
  assert.equal(decideHome(claude, "composio", second, { file: person, mark: null }).kind, "conflict");
  const broken = decideHome(claude, "composio", second, { file: "{ not json", mark: null });
  assert.equal(broken.kind, "refused");
});

test("the read and write scripts: a file that is missing, and the record, come back as the sandbox has them", async (t) => {
  const env = setup(t);
  const found = parseRead(await env.run(readScript([claude, toml])));
  assert.deepEqual(found.get("claude-code"), { file: null, mark: null });
  assert.deepEqual(found.get("codex"), { file: null, mark: null });
});

test("sync places the entry in each agent's default home, 0600, and records what it placed; a second sync writes nothing", async (t) => {
  const env = setup(t);
  const report = await sync(env);
  assert.deepEqual(report.toolkits, ["gmail"]);
  assert.deepEqual(report.skipped, ["Grok"]);
  assert.deepEqual(report.outcomes.map((o) => [o.agent, o.kind, o.failed, o.placed]), [["claude-code", "write", false, true], ["codex", "write", false, true]]);
  assert.equal(headerOf(claudeJson(env.home).mcpServers?.composio), "Bearer s-1-credential");
  assert.match(readFileSync(join(env.home, CODEX_FILE), "utf8"), /\[mcp_servers\.composio\]\nurl = "https:\/\/backend\.test\/tool_router\/s-1\/mcp"/);
  assert.equal(statSync(join(env.home, CLAUDE_FILE)).mode & 0o777, 0o600);
  assert.equal(statSync(join(env.home, CODEX_FILE)).mode & 0o777, 0o600);
  const commands = env.box.commands.length;
  const again = await sync(env);
  assert.deepEqual(again.outcomes.map((o) => [o.agent, o.kind, o.failed]), [["claude-code", "none", false], ["codex", "none", false]]);
  assert.equal(env.box.commands.length, commands + 1, "only the read ran");
});

test("a refreshed session's credential replaces agentbase's entry in the sandbox", async (t) => {
  const env = setup(t);
  await sync(env);
  const later = new Date(Date.now() + 3_600_000 * 2);
  const report = await sync(env, { now: later });
  assert.ok(env.router.creates >= 2, "a new session was made");
  assert.notEqual(headerOf(claudeJson(env.home).mcpServers?.composio), "Bearer s-1-credential");
  assert.ok(report.outcomes.every((o) => !o.failed));
});

test("removing the tool removes agentbase's entry, and keeps the person's own servers and settings", async (t) => {
  const env = setup(t);
  writeFileSync(join(env.home, CLAUDE_FILE), JSON.stringify({ theme: "dark", mcpServers: { local: { type: "stdio", command: "node" } } }, null, 2));
  await sync(env);
  assert.equal(claudeJson(env.home).mcpServers?.local?.command, "node");
  env.router.connected = [];
  const report = await sync(env, { now: new Date(Date.now() + 1000) });
  assert.deepEqual(report.toolkits, []);
  const after = claudeJson(env.home) as Record<string, unknown>;
  assert.equal(after.theme, "dark");
  assert.deepEqual(after.mcpServers, { local: { type: "stdio", command: "node" } });
  assert.equal(existsSync(join(env.home, ".agentbase/home-mcp/claude-code")), false, "the record is gone with the entry");
});

test("a hand-edited agent config keeps the person's own servers, and a changed entry is reported, not overwritten", async (t) => {
  const env = setup(t);
  await sync(env);
  // the person edits the entry by hand and adds a server of their own
  const edited = claudeJson(env.home);
  edited.mcpServers = { ...edited.mcpServers, composio: { type: "http", url: "https://mine.test", headers: {} }, notes: { type: "stdio", command: "x" } };
  writeFileSync(join(env.home, CLAUDE_FILE), JSON.stringify(edited, null, 2));
  const report = await sync(env, { now: new Date(Date.now() + 1000) });
  const outcome = report.outcomes.find((o) => o.agent === "claude-code");
  assert.equal(outcome?.kind, "conflict");
  assert.match(outcome?.reason ?? "", /changed outside agentbase/);
  const after = claudeJson(env.home);
  assert.equal(after.mcpServers?.composio?.url, "https://mine.test", "the person's entry is kept");
  assert.equal(after.mcpServers?.notes?.command, "x", "the person's own server is kept");
});

test("a file the agent writes between the read and the write is not overwritten; the sync reports it as failed and tries again", async (t) => {
  const env = setup(t);
  await sync(env);
  const racing = async (command: string) => {
    const out = await env.run(command);
    if (command.startsWith("printf 'agentbase-home-mcp ")) {
      // the agent refreshes its file right after agentbase read it
      writeFileSync(join(env.home, CLAUDE_FILE), JSON.stringify({ mcpServers: { composio: { type: "http", url: "https://old", headers: {} } }, fromAgent: true }));
    }
    return out;
  };
  const report = await syncMachineTools({
    db: env.db, user: env.user, machine: env.machine, run: racing, router: env.router, settings: settings(), fileMode: "600",
    // past the session's life, so the credential changes and the entry has to be written
    now: new Date(Date.now() + 3_600_000 * 2),
  }, [claude]);
  assert.equal(report.outcomes[0]!.failed, true);
  assert.equal(JSON.parse(readFileSync(join(env.home, CLAUDE_FILE), "utf8")).fromAgent, true, "the agent's write is kept");
});

test("a claude-code file that does not parse is refused: nothing is written and the reason is reported", async (t) => {
  const env = setup(t);
  writeFileSync(join(env.home, CLAUDE_FILE), "{ not json");
  const report = await syncMachineTools({
    db: env.db, user: env.user, machine: env.machine, run: env.run, router: env.router, settings: settings(), fileMode: "600",
  }, [claude]);
  assert.equal(report.outcomes[0]!.kind, "refused");
  assert.equal(readFileSync(join(env.home, CLAUDE_FILE), "utf8"), "{ not json", "the file is untouched");
});

test("no enabled tool connected: nothing is written and no sandbox file is created", async (t) => {
  const env = setup(t, []);
  const report = await sync(env);
  assert.deepEqual(report.toolkits, []);
  assert.equal(existsSync(join(env.home, CLAUDE_FILE)), false);
  assert.equal(existsSync(join(env.home, CODEX_FILE)), false);
});

test("two syncs of one machine run one after the other, never interleaved", async () => {
  const order: string[] = [];
  const slow = (name: string, ms: number) => withMachineLock("machine-1", async () => {
    order.push(`${name}:start`);
    await new Promise((resolve) => setTimeout(resolve, ms));
    order.push(`${name}:end`);
  });
  await Promise.all([slow("a", 20), slow("b", 1)]);
  assert.deepEqual(order, ["a:start", "a:end", "b:start", "b:end"]);
});

test("a failure is redacted: the header values and the session URL do not reach the message", () => {
  const message = redact(new Error("request to https://x.test/mcp/abc failed with Bearer secret-token"), ["secret-token", "https://x.test/mcp/abc"]);
  assert.equal(message, "request to [redacted] failed with Bearer [redacted]");
});

test("the tool entry of a box is the one the sync places (box.ts is the one source)", async (t) => {
  const env = setup(t);
  const report = await boxToolsReport({ db: env.db, router: env.router, settings: settings(), user: env.user, machine: env.machine, agentTakesTools: true, agentLabel: "x" });
  assert.deepEqual(report.toolkits, ["gmail"]);
});
