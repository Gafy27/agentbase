import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const BIN = fileURLToPath(new URL("./bin.ts", import.meta.url));

/** Runs the CLI as its own process with HOME set to a temporary directory, so the real ~/.agentbase is never touched. */
function cli(home: string, ...args: string[]) {
  return spawnSync(process.execPath, [BIN, ...args], { env: { PATH: process.env.PATH, HOME: home }, encoding: "utf8" });
}

test("init writes config.json at 0600 with a token and a sealing key, creates the database, and refuses to run twice", (t) => {
  const home = mkdtempSync(join(tmpdir(), "agentbase-init-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const first = cli(home, "init");
  assert.equal(first.status, 0, first.stderr);
  const path = join(home, ".agentbase", "config.json");
  assert.equal(statSync(path).mode & 0o777, 0o600);
  const file = JSON.parse(readFileSync(path, "utf8")) as { token: string; sealKey: string };
  assert.ok(file.token.length >= 40);
  assert.equal(Buffer.from(file.sealKey, "base64").length, 32);
  assert.ok(existsSync(join(home, ".agentbase", "agentbase.db")));

  const second = cli(home, "init");
  assert.equal(second.status, 1);
  assert.match(second.stderr, /already exists/);
});

test("the commands that talk to the service need init first, and say so", (t) => {
  const home = mkdtempSync(join(tmpdir(), "agentbase-noinit-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const res = cli(home, "machines", "list");
  assert.equal(res.status, 1);
  assert.match(res.stderr, /run agentbase init/);
});

test("the command table is init, servers, sign-in and tokens, one command per agent, acp, sessions, machines, provider, connect and login per agent; the rest is gone", (t) => {
  const home = mkdtempSync(join(tmpdir(), "agentbase-usage-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const usage = cli(home, "--help").stdout;
  const names = usage.split("\n").filter((l) => l.startsWith("  agentbase ")).map((l) => l.trim().replace(/^agentbase /, "").split(/ [<\[-]/)[0]);
  assert.deepEqual(names, [
    "init", "serve", "server add", "server use", "server list", "server remove", "login", "logout", "tokens create", "tokens list", "tokens revoke",
    "provider add", "provider list", "provider remove", "machines create", "machines list", "machines delete",
    "token new", "token list", "token revoke", "login claude", "login codex", "login grok", "claude", "codex", "grok", "sessions", "connect", "tools", "tools enable", "tools disable", "tools connect", "connect list", "disconnect", "acp", "daemon",
  ]);
  assert.match(usage, /^providers: .*\bdevice\b/m, "the provider list comes from the registry, plus device");
  assert.match(usage, /agentbase claude <machine> .*\[--headless --prompt\|-p <text> \[--permissions ask\|edits\|all\]\]/, "the agent command lists its headless flags");
});

test("provider add takes no device: a device is a machine, and the key prompt is never reached (docs/devices.md)", (t) => {
  const home = mkdtempSync(join(tmpdir(), "agentbase-device-provider-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const res = cli(home, "provider", "add", "device", "fitlet");
  assert.equal(res.status, 1);
  assert.match(res.stderr, /expected one of "e2b"\|"daytona"\|"instabox"\|"sandboxplease"\|"freestyle"\|"agent37"\|"boxd"\|"boat"\|"vercel"/);
  assert.doesNotMatch(res.stdout + res.stderr, /API key/);
});

test("--pick needs a terminal, and it does not combine with --repo or --resume", (t) => {
  const home = mkdtempSync(join(tmpdir(), "agentbase-pick-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const both = cli(home, "claude", "dev", "--pick", "--repo", "https://github.com/you/app.git");
  assert.notEqual(both.status, 0);
  assert.match(both.stderr, /--pick and --repo both name a repo: give one/);
  const resume = cli(home, "claude", "dev", "--pick", "--resume", "00000000-0000-4000-8000-000000000000");
  assert.notEqual(resume.status, 0);
  assert.match(resume.stderr, /--pick starts a new session; --resume already has its repo/);
  // no terminal here (a spawned process), so the pick is refused before any server is asked
  const piped = cli(home, "claude", "dev", "--pick");
  assert.notEqual(piped.status, 0);
  assert.match(piped.stderr, /--pick needs a terminal: pass --repo <url> instead/);
});
