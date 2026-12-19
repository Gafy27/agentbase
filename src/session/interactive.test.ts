import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { Config } from "../config.ts";
import { seal } from "../credentials/vault.ts";
import { memoryBuildLock } from "../sandbox/provision.ts";
import type { SandboxRecord } from "../sandbox/record.ts";
import { connectSubscription, ConflictError, createMachine, getMachine, markPaired, NotFoundError, putConnection } from "../storage/store.ts";
import { tempDb } from "../test-db.ts";
import { startAgentSession, type SessionDeps } from "./interactive.ts";
import { fakeSandbox } from "./fake-sandbox.ts";
import { setToolEnabled } from "../storage/store.ts";
import type { ToolRouter, ToolSession } from "../composio/port.ts";

const KEY = randomBytes(32);
const SANDBOX: SandboxRecord = { provider: "instabox", cpu: 4, memory_gib: 8, timeout_minutes: 10, image: null, connection: null };
const LOGIN = JSON.stringify({ claudeAiOauth: { accessToken: "a-token", refreshToken: "r-token", expiresAt: Date.now() + 3_600_000 } });

/** One user with a live InstaBox machine named dev, a provider key and a Claude login. */
function setup(t: { after: (fn: () => void) => void }) {
  const db = tempDb();
  t.after(db.close);
  const { user } = db;
  const { machine } = createMachine(db, user, "dev", SANDBOX);
  putConnection(db, user, "instabox", "default", seal(KEY, "ib-test-key"));
  connectSubscription(db, user, "anthropic", seal(KEY, LOGIN), new Date(Date.now() + 3_600_000));
  const fake = fakeSandbox();
  const deps: SessionDeps = {
    secret: KEY,
    tools: { env: Config.parse({}).connectors, router: null, composio: Config.parse({}).composio },
    sandbox: () => fake.adapter,
    defaultAgent: "claude-code",
    buildLock: memoryBuildLock(),
  };
  return { db, user, machine, deps, fake };
}

test("a machine that is not running is created, recorded as running, and attached", async (t) => {
  const { db, user, machine, deps, fake } = setup(t);
  assert.equal(getMachine(db, user, "dev").state, null);

  const started = await startAgentSession(db, deps, user, "dev");

  assert.equal(started.sandboxId, "sbx-1");
  assert.deepEqual(fake.calls, ["ensureImage", `create:${machine.id}:4x8`, "run:sbx-1", "run:sbx-1", "run:sbx-1", "run:sbx-1"], "the image is built, the sandbox created, the stored logins copied in (read, then write), then the session's login placed and its launch placed");
  const after = getMachine(db, user, "dev");
  assert.equal(after.state, "running");
  assert.equal(after.provider_sandbox_id, "sbx-1");
  assert.ok(started.command.length > 0);
});

test("a provider with no terminal path is refused before any sandbox is created, so no session is left running", async (t) => {
  const { db, user, machine, deps } = setup(t);
  const headless = fakeSandbox("none");
  const headlessDeps: SessionDeps = { ...deps, sandbox: () => headless.adapter };

  await assert.rejects(startAgentSession(db, headlessDeps, user, "dev"), (err: unknown) => err instanceof ConflictError && /headless only/.test(err.message));

  assert.deepEqual(headless.calls, [], "no image, sandbox or command was touched");
  assert.equal(getMachine(db, user, "dev").state, null, `${machine.name} was not started`);
});

test("a second session on a running machine reuses its sandbox and creates nothing", async (t) => {
  const { db, user, deps, fake } = setup(t);
  await startAgentSession(db, deps, user, "dev");
  fake.calls.length = 0;

  const again = await startAgentSession(db, deps, user, "dev");

  assert.equal(again.sandboxId, "sbx-1");
  assert.equal(fake.created(), 1, "only the first session created a sandbox");
  assert.deepEqual(fake.calls, ["run:sbx-1", "run:sbx-1"], "no build, no create: the login is placed in the running sandbox, then the launch");
});

test("two sessions on one machine share the sandbox but get their own session id and config directory", async (t) => {
  const { db, user, deps, fake } = setup(t);
  const first = await startAgentSession(db, deps, user, "dev");
  const second = await startAgentSession(db, deps, user, "dev");

  assert.equal(first.sandboxId, second.sandboxId, "one sandbox for both");
  assert.notEqual(first.session, second.session, "each session has its own conversation");
  assert.equal(fake.created(), 1);
  assert.ok(fake.commands.some((c) => c.includes(first.session)), "the first login is placed in its own directory");
  assert.ok(fake.commands.some((c) => c.includes(second.session)), "the second login is placed in its own directory");
});

test("a session with a repo is resumed by its id: same conversation and working directory, and a repo cannot be named again", async (t) => {
  const { db, user, deps, fake } = setup(t);
  const first = await startAgentSession(db, deps, user, "dev", { repo: "https://example.com/team/app.git" });
  assert.match(first.command, new RegExp(`^tmux new-session -A -s ${first.session} `));
  assert.match(first.command, /cd .* && .*--session-id /);
  assert.ok(fake.commands.some((c) => c.includes("worktree add") && c.includes(first.session)), "a worktree of the repo for the session");

  const beforeResume = fake.commands.length;
  const again = await startAgentSession(db, deps, user, "dev", { resume: first.session });
  assert.equal(again.session, first.session, "the same session");
  assert.match(again.command, /--resume /);
  assert.ok(!again.command.includes("--session-id"));
  assert.ok(fake.commands.slice(beforeResume).some((c) => c.includes(`if [ ! -d`)), "the workspace step is guarded, so resuming does not make a second worktree");

  await assert.rejects(startAgentSession(db, deps, user, "dev", { resume: first.session, repo: "https://example.com/x.git" }), ConflictError);
  await assert.rejects(startAgentSession(db, deps, user, "dev", { resume: "9b1e5a36-6f1d-4c1e-8a4f-2d7c1b0e5f10" }), NotFoundError);
});

test("a recorded sandbox the provider removed is replaced, and the machine records the new one", async (t) => {
  const { db, user, deps, fake } = setup(t);
  const first = await startAgentSession(db, deps, user, "dev");
  assert.equal(first.sandboxId, "sbx-1");

  fake.gone.add("sbx-1");
  const again = await startAgentSession(db, deps, user, "dev");

  assert.equal(again.sandboxId, "sbx-2", "a new sandbox replaces the removed one");
  assert.equal(fake.created(), 2);
  assert.equal(getMachine(db, user, "dev").provider_sandbox_id, "sbx-2");
});

test("a resumed session whose sandbox was removed says its conversation is gone, and starts nothing", async (t) => {
  const { db, user, deps, fake } = setup(t);
  const first = await startAgentSession(db, deps, user, "dev");
  fake.gone.add("sbx-1");

  await assert.rejects(startAgentSession(db, deps, user, "dev", { resume: first.session }), /conversation is gone/);
  assert.equal(fake.created(), 1, "no sandbox is made for a resume that cannot be restored");
});

test("a codex session places its OpenAI login in its own config dir and starts codex there", async (t) => {
  const { db, user, deps, fake } = setup(t);
  connectSubscription(db, user, "openai", seal(KEY, JSON.stringify({ OPENAI_API_KEY: "sk-test-key" })), new Date(Date.now() + 3_600_000));

  const started = await startAgentSession(db, deps, user, "dev", { agent: "codex", model: "gpt-6.1-terra" });

  assert.ok(fake.commands.some((c) => c.includes(`/${started.session}/codex"/auth.json`)), "the login is placed as the codex auth file in the session's own dir");
  assert.ok(!fake.commands.some((c) => c.includes(`/${started.session}/claude"`)), "no claude file is placed for a codex session");
  assert.match(started.command, /CODEX_HOME=/);
  assert.ok(started.command.includes("gpt-6.1-terra"), "the session runs the model it was started with");
});

test("a codex session with no OpenAI login is refused before it creates anything", async (t) => {
  const { db, user, deps, fake } = setup(t);
  await assert.rejects(startAgentSession(db, deps, user, "dev", { agent: "codex" }), /no codex login: run login codex first/);
  assert.equal(fake.created(), 0);
});

test("a model the agent does not run is refused (agent models are the agent's own)", async (t) => {
  const { db, user, deps } = setup(t);
  await assert.rejects(startAgentSession(db, deps, user, "dev", { model: "gpt-6.1-terra" }), /is not a model claude-code runs/);
});

test("on a machine paired with an ADE, the ADE agents' logins are synced before the session's login is placed", async (t) => {
  const { db, user, deps, fake } = setup(t);
  await startAgentSession(db, deps, user, "dev");
  assert.ok(fake.commands.some((c) => c.includes("agentbase-ade-login")), "a new sandbox gets the stored logins when it starts, even with no ADE");
  markPaired(db, user, "dev", "t3");
  fake.commands.length = 0;
  await startAgentSession(db, deps, user, "dev");
  assert.match(fake.commands[0]!, /agentbase-ade-login/, "the read comes first");
  assert.match(fake.commands[1]!, /"\$HOME\/\.claude"/, "the stored Claude login goes to Claude's own home");
  assert.match(fake.commands[2]!, /\.agentbase\/sessions\//, "then the session's own placement");
});

/** A tool router with one session that the test can see the connections of. Nothing is stored in it: the box logic is what is tested. */
function toolRouter(connected: string[]): ToolRouter {
  const session = (id: string): ToolSession => ({
    id,
    mcp: { url: `https://backend.composio.dev/tool_router/${id}/mcp`, headers: { Authorization: `Bearer ${id}-credential` } },
    async connections(toolkits) { return Object.fromEntries(toolkits.map((t) => [t, connected.includes(t)])); },
    async connectLink(toolkit) { return `https://connect.example/${toolkit}`; },
  });
  return { async toolkitExists() { return true; }, async catalog() { return []; }, async connectedToolkits() { return connected; }, async create() { return session("s-1"); }, async resume(id) { return session(id); } };
}

test("a tool the person has not connected does not stop the start: the session runs without it and says so", async (t) => {
  const { db, user, deps } = setup(t);
  const composio = Config.parse({}).composio;
  deps.tools = { ...deps.tools, router: toolRouter([]), composio };
  setToolEnabled(db, user, "gmail", true);
  const started = await startAgentSession(db, deps, user, "dev");
  assert.ok(started.notices.some((n) => n.includes("gmail") && n.includes("not connected")), "the start names the tool it left out");
  assert.ok(!started.command.includes("--mcp-config"), "no MCP file, since no tool is connected");
});

test("with the tool connected, Claude Code's MCP file is placed in its config dir before the agent starts, and the command names it", async (t) => {
  const { db, user, deps, fake } = setup(t);
  const composio = Config.parse({}).composio;
  deps.tools = { ...deps.tools, router: toolRouter(["gmail"]), composio };
  setToolEnabled(db, user, "gmail", true);
  const started = await startAgentSession(db, deps, user, "dev");
  const placed = fake.commands.find((c) => c.includes("/mcp.json"));
  assert.ok(placed, "the MCP file is written with the session's files");
  assert.ok(started.command.includes("--mcp-config"), "the command reads it from the config dir");
  assert.ok(!started.command.includes("Bearer"), "the agent's command carries no credential");
  assert.ok(!placed.includes("s-1-credential"), "the file's credential is base64 in the placing command, never plain text");
  // The blob that precedes the mcp.json path is that file's content (placeFile writes the content, then names the file).
  const blob = [...placed.slice(0, placed.indexOf("/mcp.json")).matchAll(/printf %s '([A-Za-z0-9+/=]+)'/g)].at(-1)![1]!;
  const file = Buffer.from(blob, "base64").toString("utf8");
  assert.ok(file.includes("Bearer s-1-credential"), "decoded, the file carries the header for the box's agent");
});
