import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { open, seal } from "../credentials/vault.ts";
import { claudeCode } from "../agents/claude-code/index.ts";
import { codex } from "../agents/codex/index.ts";
import { connectSubscription, subscriptionSealed } from "../storage/store.ts";
import { tempDb } from "../test-db.ts";
import { decide, hashOf, parseRead, readScript, writeScript } from "./login-sync.ts";
import { syncAdeLogins } from "./logins.ts";

const KEY = randomBytes(32);
const claude = (access: string) => JSON.stringify({ claudeAiOauth: { accessToken: access, refreshToken: `r-${access}`, expiresAt: 1_900_000_000_000 } });
const codexLogin = (access: string) => JSON.stringify({ OPENAI_API_KEY: null, tokens: { access_token: access, refresh_token: `r-${access}` } });

/** A sandbox of its own: a temp HOME that `run` runs commands in with sh, as a provider's exec does. */
function sandbox(t: { after: (fn: () => void) => void }) {
  const home = mkdtempSync(join(tmpdir(), "ade-logins-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const commands: string[] = [];
  const run = async (command: string) => {
    commands.push(command);
    return execFileSync("sh", ["-c", command], { env: { PATH: process.env.PATH, HOME: home }, encoding: "utf8" });
  };
  const claudeFile = join(home, ".claude", ".credentials.json");
  const codexFile = join(home, ".codex", "auth.json");
  return { home, run, commands, claudeFile, codexFile };
}

function store(t: { after: (fn: () => void) => void }) {
  const db = tempDb();
  t.after(db.close);
  return db;
}

test("decide: the stored login is the one source, and a refresh in the sandbox is taken back", () => {
  const a = claude("a");
  const b = claude("b");
  const c = claude("c");
  // nothing there, or not this agent's login: the stored one is placed
  assert.deepEqual(decide(claudeCode, a, { file: null, placed: null }), { kind: "place", text: a, expect: "none" });
  assert.equal(decide(claudeCode, a, { file: "garbage", placed: null }).kind, "place");
  // the same token: nothing to write, the record is made when it is missing
  assert.deepEqual(decide(claudeCode, a, { file: a, placed: hashOf(a) }), { kind: "none" });
  assert.deepEqual(decide(claudeCode, a, { file: a, placed: null }), { kind: "mark", expect: hashOf(a) });
  // agentbase's file, unchanged, and a new stored login: placed
  assert.equal(decide(claudeCode, b, { file: a, placed: hashOf(a) }).kind, "place");
  // the agent refreshed the file, the stored login is still the placed one: the file is stored
  assert.deepEqual(decide(claudeCode, a, { file: b, placed: hashOf(a) }), { kind: "store", text: b, expect: hashOf(b) });
  // both changed: the stored login wins
  assert.equal(decide(claudeCode, c, { file: b, placed: hashOf(a) }).kind, "place");
  // a login agentbase never placed: the stored login wins
  assert.equal(decide(claudeCode, a, { file: b, placed: null }).kind, "place");
  // no stored login: agentbase's own file goes, anyone else's stays
  assert.deepEqual(decide(claudeCode, null, { file: a, placed: hashOf(a) }), { kind: "remove", expect: hashOf(a) });
  assert.deepEqual(decide(claudeCode, null, { file: b, placed: hashOf(a) }), { kind: "none" });
  assert.deepEqual(decide(claudeCode, null, { file: null, placed: null }), { kind: "none" });
});

test("the read script reports each agent's file and record, and a sandbox with neither", async (t) => {
  const box = sandbox(t);
  assert.deepEqual([...parseRead(await box.run(readScript([claudeCode, codex])))], [["claude-code", { file: null, placed: null }], ["codex", { file: null, placed: null }]]);
  mkdirSync(join(box.home, ".claude"));
  writeFileSync(box.claudeFile, `${claude("x")}\n`);
  const found = parseRead(await box.run(readScript([claudeCode])));
  assert.equal(found.get("claude-code")?.file, `${claude("x")}\n`, "the file comes back byte for byte");
});

test("sync places the stored login 0600 in the agent's home, under a private directory, and records it", async (t) => {
  const db = store(t);
  const box = sandbox(t);
  connectSubscription(db, db.user, "anthropic", seal(KEY, claude("a")), new Date(Date.now() + 3_600_000));
  connectSubscription(db, db.user, "openai", seal(KEY, codexLogin("o")), new Date(Date.now() + 3_600_000));
  const done = await syncAdeLogins(db, KEY, db.user, box.run, [claudeCode, codex]);
  assert.deepEqual(done, [{ agent: "claude-code", step: "place", done: true }, { agent: "codex", step: "place", done: true }]);
  assert.equal(readFileSync(box.claudeFile, "utf8"), claude("a"));
  assert.equal(readFileSync(box.codexFile, "utf8"), codexLogin("o"));
  assert.equal(statSync(box.claudeFile).mode & 0o777, 0o600);
  assert.equal(statSync(join(box.home, ".agentbase", "ade-logins")).mode & 0o777, 0o700);
  assert.equal(readFileSync(join(box.home, ".agentbase", "ade-logins", "claude-code"), "utf8"), hashOf(claude("a")));
  // a second sync finds everything in step and writes nothing
  const before = box.commands.length;
  assert.deepEqual(await syncAdeLogins(db, KEY, db.user, box.run, [claudeCode, codex]), [{ agent: "claude-code", step: "none", done: true }, { agent: "codex", step: "none", done: true }]);
  assert.equal(box.commands.length, before + 1, "only the read ran");
});

test("a refresh the agent made in the sandbox is stored, and a login connected later replaces the file", async (t) => {
  const db = store(t);
  const box = sandbox(t);
  connectSubscription(db, db.user, "anthropic", seal(KEY, claude("a")), new Date(Date.now() + 3_600_000));
  await syncAdeLogins(db, KEY, db.user, box.run, [claudeCode]);
  // claude refreshes its token in the sandbox
  writeFileSync(box.claudeFile, claude("b"));
  assert.deepEqual(await syncAdeLogins(db, KEY, db.user, box.run, [claudeCode]), [{ agent: "claude-code", step: "store", done: true }]);
  assert.equal(open(KEY, subscriptionSealed(db, db.user, "anthropic")!), claude("b"), "the refreshed login is the stored one");
  // the person connects a new login in agentbase: the sandbox gets it
  connectSubscription(db, db.user, "anthropic", seal(KEY, claude("c")), new Date(Date.now() + 3_600_000));
  assert.deepEqual(await syncAdeLogins(db, KEY, db.user, box.run, [claudeCode]), [{ agent: "claude-code", step: "place", done: true }]);
  assert.equal(readFileSync(box.claudeFile, "utf8"), claude("c"));
});

test("a file that changes between the read and the write is left as it is, for the next sync", async (t) => {
  const db = store(t);
  const box = sandbox(t);
  connectSubscription(db, db.user, "anthropic", seal(KEY, claude("a")), new Date(Date.now() + 3_600_000));
  const racing = async (command: string) => {
    const out = await box.run(command);
    // the agent refreshes right after agentbase read the file
    if (command.includes("agentbase-ade-login")) {
      mkdirSync(join(box.home, ".claude"), { recursive: true });
      writeFileSync(box.claudeFile, claude("z"));
    }
    return out;
  };
  assert.deepEqual(await syncAdeLogins(db, KEY, db.user, racing, [claudeCode]), [{ agent: "claude-code", step: "place", done: false }]);
  assert.equal(readFileSync(box.claudeFile, "utf8"), claude("z"), "the agent's write is not overwritten");
});

test("with no stored login, agentbase removes only the file it placed", async (t) => {
  const db = store(t);
  const box = sandbox(t);
  connectSubscription(db, db.user, "anthropic", seal(KEY, claude("a")), new Date(Date.now() - 1000)); // expired: no stored login
  mkdirSync(join(box.home, ".claude"));
  writeFileSync(box.claudeFile, claude("mine"));
  assert.deepEqual(await syncAdeLogins(db, KEY, db.user, box.run, [claudeCode]), [{ agent: "claude-code", step: "none", done: true }]);
  assert.equal(readFileSync(box.claudeFile, "utf8"), claude("mine"), "a login agentbase did not place stays");
  mkdirSync(join(box.home, ".agentbase", "ade-logins"), { recursive: true });
  writeFileSync(join(box.home, ".agentbase", "ade-logins", "claude-code"), hashOf(claude("mine")));
  assert.deepEqual(await syncAdeLogins(db, KEY, db.user, box.run, [claudeCode]), [{ agent: "claude-code", step: "remove", done: true }]);
  assert.equal(existsSync(box.claudeFile), false);
});

test("no login text reaches an error, and the write script carries it only as base64", async (t) => {
  const db = store(t);
  connectSubscription(db, db.user, "anthropic", seal(KEY, claude("secret-token")), new Date(Date.now() + 3_600_000));
  await assert.rejects(
    syncAdeLogins(db, KEY, db.user, async () => { throw new Error(`exit 1: ${claude("secret-token")}`); }, [claudeCode]),
    (err: Error) => !err.message.includes("secret-token") && /could not read/.test(err.message),
  );
  const script = writeScript([{ agent: claudeCode, step: { kind: "place", text: claude("secret-token"), expect: "none" } }]);
  assert.ok(!script.includes("secret-token"));
  assert.equal(writeScript([{ agent: claudeCode, step: { kind: "none" } }]), "");
});
