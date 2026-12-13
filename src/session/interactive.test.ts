import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { Config } from "../config.ts";
import { seal } from "../credentials/vault.ts";
import { memoryBuildLock } from "../sandbox/provision.ts";
import type { SandboxRecord } from "../sandbox/record.ts";
import { SandboxGoneError, type SandboxAdapter } from "../ports.ts";
import { connectSubscription, ConflictError, createMachine, getMachine, NotFoundError, putConnection } from "../storage/store.ts";
import { tempDb } from "../test-db.ts";
import { startClaudeSession, type SessionDeps } from "./interactive.ts";

const KEY = randomBytes(32);
const SANDBOX: SandboxRecord = { provider: "instabox", cpu: 4, memory_gib: 8, timeout_minutes: 10, image: null, connection: null };
const LOGIN = JSON.stringify({ claudeAiOauth: { accessToken: "a-token", refreshToken: "r-token", expiresAt: Date.now() + 3_600_000 } });

/**
 * A sandbox adapter that records each call in order. Only the calls a session makes are implemented; the rest are not reached.
 * The build step is a no-op that records itself, so a test can see it ran before the create.
 */
function fakeSandbox() {
  const calls: string[] = [];
  const commands: string[] = [];
  const gone = new Set<string>();
  let created = 0;
  const adapter = {
    imageTag: "agentbase-test",
    async ensureImage() {
      calls.push("ensureImage");
    },
    async create(spec: Pick<SandboxRecord, "cpu" | "memory_gib" | "image">, tag: string) {
      created += 1;
      calls.push(`create:${tag}:${spec.cpu}x${spec.memory_gib}`);
      return `sbx-${created}`;
    },
    async run(id: string, command: string) {
      calls.push(`run:${id}`);
      if (gone.has(id)) throw new SandboxGoneError(`sandbox ${id} is gone`);
      commands.push(command);
      return "";
    },
  };
  return { calls, commands, gone, adapter: adapter as unknown as SandboxAdapter, created: () => created };
}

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
    tools: { env: Config.parse({}).connectors },
    sandbox: () => fake.adapter,
    models: ["claude-sonnet-5-5"],
    buildLock: memoryBuildLock(),
  };
  return { db, user, machine, deps, fake };
}

test("a machine that is not running is created, recorded as running, and attached (P18.2 D8)", async (t) => {
  const { db, user, machine, deps, fake } = setup(t);
  assert.equal(getMachine(db, user, "dev").state, null);

  const started = await startClaudeSession(db, deps, user, "dev");

  assert.equal(started.sandboxId, "sbx-1");
  assert.deepEqual(fake.calls, ["ensureImage", `create:${machine.id}:4x8`, "run:sbx-1"], "the image is built, the sandbox created, then the login placed");
  const after = getMachine(db, user, "dev");
  assert.equal(after.state, "running");
  assert.equal(after.provider_sandbox_id, "sbx-1");
  assert.ok(started.command.length > 0);
});

test("a second session on a running machine reuses its sandbox and creates nothing (P18.2 D8)", async (t) => {
  const { db, user, deps, fake } = setup(t);
  await startClaudeSession(db, deps, user, "dev");
  fake.calls.length = 0;

  const again = await startClaudeSession(db, deps, user, "dev");

  assert.equal(again.sandboxId, "sbx-1");
  assert.equal(fake.created(), 1, "only the first session created a sandbox");
  assert.deepEqual(fake.calls, ["run:sbx-1"], "no build, no create: the login is placed in the running sandbox");
});

test("two sessions on one machine share the sandbox but get their own session id and config directory", async (t) => {
  const { db, user, deps, fake } = setup(t);
  const first = await startClaudeSession(db, deps, user, "dev");
  const second = await startClaudeSession(db, deps, user, "dev");

  assert.equal(first.sandboxId, second.sandboxId, "one sandbox for both");
  assert.notEqual(first.session, second.session, "each session has its own conversation");
  assert.equal(fake.created(), 1);
  assert.ok(fake.commands.some((c) => c.includes(first.session)), "the first login is placed in its own directory");
  assert.ok(fake.commands.some((c) => c.includes(second.session)), "the second login is placed in its own directory");
});

test("a session with a repo is resumed by its id: same conversation and working directory, and a repo cannot be named again (P21)", async (t) => {
  const { db, user, deps, fake } = setup(t);
  const first = await startClaudeSession(db, deps, user, "dev", { repo: "https://example.com/team/app.git" });
  assert.match(first.command, /^cd /);
  assert.match(first.command, /--session-id /);
  assert.ok(fake.commands.some((c) => c.includes("worktree add") && c.includes(first.session)), "a worktree of the repo for the session");

  const again = await startClaudeSession(db, deps, user, "dev", { resume: first.session });
  assert.equal(again.session, first.session, "the same session");
  assert.match(again.command, /--resume /);
  assert.ok(!again.command.includes("--session-id"));
  assert.ok(fake.commands[1]!.includes(`if [ ! -d`), "the workspace step is guarded, so resuming does not make a second worktree");

  await assert.rejects(startClaudeSession(db, deps, user, "dev", { resume: first.session, repo: "https://example.com/x.git" }), ConflictError);
  await assert.rejects(startClaudeSession(db, deps, user, "dev", { resume: "9b1e5a36-6f1d-4c1e-8a4f-2d7c1b0e5f10" }), NotFoundError);
});

test("a recorded sandbox the provider removed is replaced, and the machine records the new one (P21)", async (t) => {
  const { db, user, deps, fake } = setup(t);
  const first = await startClaudeSession(db, deps, user, "dev");
  assert.equal(first.sandboxId, "sbx-1");

  fake.gone.add("sbx-1");
  const again = await startClaudeSession(db, deps, user, "dev");

  assert.equal(again.sandboxId, "sbx-2", "a new sandbox replaces the removed one");
  assert.equal(fake.created(), 2);
  assert.equal(getMachine(db, user, "dev").provider_sandbox_id, "sbx-2");
});

test("a resumed session whose sandbox was removed says its conversation is gone, and starts nothing (P21)", async (t) => {
  const { db, user, deps, fake } = setup(t);
  const first = await startClaudeSession(db, deps, user, "dev");
  fake.gone.add("sbx-1");

  await assert.rejects(startClaudeSession(db, deps, user, "dev", { resume: first.session }), /conversation is gone/);
  assert.equal(fake.created(), 1, "no sandbox is made for a resume that cannot be restored");
});
