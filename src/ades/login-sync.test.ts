// The shared sync (src/ades/login-sync.ts) with a store of its own: the same fixtures as src/ades/logins.test.ts, and a sandbox that runs the
// sync's commands with sh in a temp HOME. The local database is not involved, so this is the sync's own behaviour.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeCode } from "../agents/claude-code/index.ts";
import { hashOf, keepLogins, syncLogins, type AdeLoginStore } from "./login-sync.ts";

const claude = (access: string) => JSON.stringify({ claudeAiOauth: { accessToken: access, refreshToken: `r-${access}`, expiresAt: 1_900_000_000_000 } });
const bytes = (text: string) => new TextEncoder().encode(text);

/** A store that keeps one login in memory, with the compare-and-swap `replace` has in the database. `held` is the login as the store holds it. */
function memoryStore(initial: string | null, { accept = true } = {}) {
  const state = { held: initial === null ? null : { text: initial, sealed: bytes(initial) }, replaced: [] as string[] };
  const store: AdeLoginStore = {
    async read() {
      return state.held && { plain: state.held.text, expected: state.held.sealed };
    },
    async replace(_provider, expected, text) {
      state.replaced.push(text);
      if (!accept || state.held === null || Buffer.compare(Buffer.from(state.held.sealed), Buffer.from(expected)) !== 0) return false;
      state.held = { text, sealed: bytes(text) };
      return true;
    },
  };
  return { store, state };
}

/** A sandbox of its own: a temp HOME that `run` runs commands in with sh, as a provider's exec does. */
function sandbox(t: { after: (fn: () => void) => void }) {
  const home = mkdtempSync(join(tmpdir(), "ade-login-sync-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const run = async (command: string) => execFileSync("sh", ["-c", command], { env: { PATH: process.env.PATH, HOME: home }, encoding: "utf8" });
  return { home, run, claudeFile: join(home, ".claude", ".credentials.json") };
}

test("a stored login is placed through the store's read, and recorded as placed", async (t) => {
  const box = sandbox(t);
  const { store } = memoryStore(claude("a"));
  assert.deepEqual(await syncLogins(store, box.run, [claudeCode]), [{ agent: "claude-code", step: "place", done: true }]);
  assert.equal(readFileSync(box.claudeFile, "utf8"), claude("a"));
  assert.equal(readFileSync(join(box.home, ".agentbase", "ade-logins", "claude-code"), "utf8"), hashOf(claude("a")));
});

test("a sandbox's refresh goes to the store through replace, with the login it started from as expected", async (t) => {
  const box = sandbox(t);
  const { store, state } = memoryStore(claude("a"));
  await syncLogins(store, box.run, [claudeCode]);
  mkdirSync(join(box.home, ".claude"), { recursive: true });
  writeFileSync(box.claudeFile, claude("b"));
  assert.deepEqual(await syncLogins(store, box.run, [claudeCode]), [{ agent: "claude-code", step: "store", done: true }]);
  assert.deepEqual(state.replaced, [claude("b")]);
  assert.equal(state.held?.text, claude("b"));
});

test("a refresh the store will not take (the login changed meanwhile) is not marked as placed: the step is none", async (t) => {
  const box = sandbox(t);
  const { store, state } = memoryStore(claude("a"));
  await syncLogins(store, box.run, [claudeCode]);
  mkdirSync(join(box.home, ".claude"), { recursive: true });
  writeFileSync(box.claudeFile, claude("b"));
  const refused = { ...store, replace: async () => false };
  assert.deepEqual(await syncLogins(refused, box.run, [claudeCode]), [{ agent: "claude-code", step: "none", done: true }]);
  assert.equal(state.held?.text, claude("a"), "the held login is unchanged by the refused write");
});

test("a sandbox that cannot be read throws with no login in the message", async () => {
  const { store } = memoryStore(claude("secret-token"));
  await assert.rejects(
    syncLogins(store, async () => { throw new Error(`exit 1: ${claude("secret-token")}`); }, [claudeCode]),
    (err: Error) => err.message === "could not read the agent logins on the sandbox",
  );
});

test("keepLogins never throws, and logs the machine name and the error's message only", async (t) => {
  const { store } = memoryStore(claude("secret-token"));
  const logged: string[] = [];
  const restore = console.error;
  console.error = (...args: unknown[]) => logged.push(args.join(" "));
  t.after(() => { console.error = restore; });
  await keepLogins(store, "dev", async () => { throw new Error("sandbox gone"); }, [claudeCode]);
  assert.deepEqual(logged, ["machine dev: ADE agent logins not synced: could not read the agent logins on the sandbox"]);
  assert.ok(!logged.join("").includes("secret-token"));
});
