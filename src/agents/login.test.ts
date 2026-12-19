import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { seal } from "../credentials/vault.ts";
import { connectSubscription } from "../storage/store.ts";
import { tempDb } from "../test-db.ts";
import { codex } from "./codex/index.ts";
import { freshenLogins, loginFor, placeLoginFile, type LoginIo } from "./login.ts";
import type { AgentProvider } from "./agent.ts";

const KEY = randomBytes(32);
const FAR = new Date(Date.now() + 3_600_000);
const codexLogin = (access: string) => JSON.stringify({ OPENAI_API_KEY: null, tokens: { id_token: "i", access_token: access, refresh_token: `r-${access}` } });

/** The codex provider with a refresh that is due, and whose refresh is `refresh` (the real one makes a network call). */
const withRefresh = (refresh: (text: string) => Promise<string>, due = true): AgentProvider => ({
  ...codex,
  login: { ...codex.login, refreshDue: () => due, refresh: async (text) => refresh(text) },
});

test("freshen stores a refreshed login, and a login connected meanwhile is not overwritten", async (t) => {
  const db = tempDb();
  t.after(db.close);
  connectSubscription(db, db.user, "openai", seal(KEY, codexLogin("old")), FAR);
  // a refresh that finds the stored login changed, as a login connected during the refresh would
  const agent = withRefresh(async () => {
    connectSubscription(db, db.user, "openai", seal(KEY, codexLogin("connected-meanwhile")), FAR);
    return codexLogin("refreshed");
  });
  await freshenLogins(db, KEY, db.user, [agent]);
  assert.equal(loginFor(db, KEY, db.user, codex)?.plain, codexLogin("connected-meanwhile"));

  await freshenLogins(db, KEY, db.user, [withRefresh(async () => codexLogin("refreshed"))]);
  assert.equal(loginFor(db, KEY, db.user, codex)?.plain, codexLogin("refreshed"));
});

test("freshen does nothing when the login is not due, and keeps it when the refresh fails", async (t) => {
  const db = tempDb();
  t.after(db.close);
  connectSubscription(db, db.user, "openai", seal(KEY, codexLogin("kept")), FAR);
  let called = 0;
  await freshenLogins(db, KEY, db.user, [withRefresh(async () => { called++; return codexLogin("x"); }, false)]);
  assert.equal(called, 0);
  // a failing refresh is logged, not thrown, and the stored login is unchanged
  const logged = console.error;
  console.error = () => {};
  try {
    await freshenLogins(db, KEY, db.user, [withRefresh(async () => { throw new Error("OpenAI answered 503"); })]);
  } finally {
    console.error = logged;
  }
  assert.equal(loginFor(db, KEY, db.user, codex)?.plain, codexLogin("kept"));
});

/** A sandbox that runs commands in a temp HOME with sh, as a provider's exec does, and records each command. */
function sandbox(t: { after: (fn: () => void) => void }) {
  const home = mkdtempSync(join(tmpdir(), "login-place-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const commands: string[] = [];
  const run = async (_sandbox: string, command: string) => {
    commands.push(command);
    return execFileSync("sh", ["-c", command], { env: { PATH: process.env.PATH, HOME: home }, encoding: "utf8" });
  };
  return { home, run, commands };
}

test("a login placed through the file API lands 0600 in a private directory, never in a command", async (t) => {
  const box = sandbox(t);
  const written: { path: string; text: string }[] = [];
  const io: LoginIo = {
    run: box.run,
    writeFile: async (_sandbox, path, text) => {
      written.push({ path, text });
      execFileSync("sh", ["-c", `printf %s ${JSON.stringify(text)} > ${JSON.stringify(path)}`], { env: { PATH: process.env.PATH, HOME: box.home } });
    },
  };
  const login = { plain: codexLogin("secret-token"), sealed: Buffer.alloc(0) };
  await placeLoginFile(io, "sb", codex, login, ".agentbase/sessions/s1/codex");
  const file = join(box.home, ".agentbase/sessions/s1/codex/auth.json");
  assert.deepEqual(written, [{ path: file, text: login.plain }]);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(statSync(join(box.home, ".agentbase/sessions/s1/codex")).mode & 0o777, 0o700);
  assert.equal(readFileSync(file, "utf8"), login.plain);
  assert.ok(box.commands.every((c) => !c.includes("secret-token")), "the login's text never reaches a command");
});

test("without a file API the login is placed by the command, as before", async (t) => {
  const box = sandbox(t);
  const login = { plain: codexLogin("cmd-token"), sealed: Buffer.alloc(0) };
  await placeLoginFile({ run: box.run }, "sb", codex, login, ".agentbase/sessions/s2/codex");
  assert.equal(readFileSync(join(box.home, ".agentbase/sessions/s2/codex/auth.json"), "utf8"), login.plain);
  assert.equal(box.commands.length, 1);
});

test("a login the agent cannot parse is refused before a file is written", async (t) => {
  const box = sandbox(t);
  let wrote = false;
  const io: LoginIo = { run: box.run, writeFile: async () => { wrote = true; } };
  await assert.rejects(placeLoginFile(io, "sb", codex, { plain: "not a login", sealed: Buffer.alloc(0) }, ".agentbase/x"));
  assert.equal(wrote, false);
});
