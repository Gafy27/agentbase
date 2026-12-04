import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer as httpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { createServer } from "../api/server.ts";
import { signup } from "../auth/auth.ts";
import { newSecret } from "../storage/entities.ts";
import { appendEvent, createKey, createOrg, hashSecret, migrate, putConnection, saveToolConnection } from "../storage/store.ts";
import { seal } from "../credentials/vault.ts";
import { type ChatIO, follow, parseChat, parseClaude, runChat } from "./chat.ts";
import { CliError, configPath, packagedUrl, readConfig, settings, writeConfig } from "./config.ts";
import { run } from "./main.ts";

const EXAMPLE = fileURLToPath(new URL("../agent-spec/examples/support-triage.agent.yaml", import.meta.url));
const CLI = fileURLToPath(new URL("./bin.ts", import.meta.url));
const AGENT = "support-triage";

// Each test gets its own database, server, key and config directory. The CLI reads its settings from the environment at call time.
async function setup() {
  const db = new PGlite();
  await migrate(db);
  const org = await createOrg(db, "acme");
  await putConnection(db, org.id, "e2b", "default", seal(Buffer.alloc(32), "e2b-test-key")); // a session needs a sandbox connection (P14.1 D3)
  const { key } = await createKey(db, org.id, null);
  const server = createServer(db, { pollMs: 10, secret: randomBytes(32) }).listen(0);
  const url = `http://localhost:${(server.address() as AddressInfo).port}`;
  Object.assign(process.env, { AGENTBASE_URL: url, AGENTBASE_API_KEY: key, XDG_CONFIG_HOME: mkdtempSync(join(tmpdir(), "agentbase-cli-")) });
  // The worker (P2.1) is not built: this is its part of a turn.
  const finishTurn = async (id: string) => {
    await appendEvent(db, org.id, id, { kind: "turn_completed", payload: {} });
    await appendEvent(db, org.id, id, { kind: "session_status", payload: { status: "idle" } });
    await db.query("UPDATE sessions SET status = 'idle' WHERE id = $1", [id]);
    await db.query("UPDATE messages SET state = 'done' WHERE session_id = $1", [id]);
  };
  const teardown = () => { server.close(); server.closeAllConnections(); };
  return { db, org, url, finishTurn, teardown };
}

async function capture(fn: () => Promise<void>): Promise<string> {
  const lines: string[] = [];
  const log = console.log;
  console.log = (...args: unknown[]) => void lines.push(args.join(" "));
  try {
    await fn();
  } finally {
    console.log = log;
  }
  return lines.join("\n");
}

/** Polls until `read` returns a value, so a test waits for the server or the child process without a fixed sleep. */
async function until<T>(read: () => Promise<T | undefined>, ms = 30_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error("timed out");
    await sleep(20);
  }
}

test("agent apply and agent list go through the API with the key from the environment (D1)", async () => {
  const t = await setup();
  assert.match(await capture(() => run(["agent", "apply", EXAMPLE])), new RegExp(`${AGENT} version 1 \\(`));
  assert.match(await capture(() => run(["agent", "apply", EXAMPLE])), /unchanged/);
  assert.match(await capture(() => run(["agent", "list"])), new RegExp(`${AGENT}\\s+v1`));
  t.teardown();
});

test("a refused spec is printed as the reasons, not as a request failure", async () => {
  const t = await setup();
  const dir = mkdtempSync(join(tmpdir(), "agentbase-cli-"));
  const bad = join(dir, "bad.agent.yaml");
  writeFileSync(bad, "not: an agent\n");
  await assert.rejects(run(["agent", "apply", bad]), (err: unknown) =>
    err instanceof CliError && err.message.length > 0 && !err.message.includes("request failed"));
  t.teardown();
});

test("sandbox apply refuses a file with an unknown provider before any request is sent", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agentbase-cli-"));
  const file = join(dir, "sandbox.yaml");
  writeFileSync(file, "id: shared\nprovider: modal\n");
  await assert.rejects(run(["sandbox", "apply", file]), (err: unknown) => err instanceof Error && err.name === "ZodError");
});

test("the environment wins over the config file, a missing address is an error, and the token file is private", async () => {
  const saved = { ...process.env };
  try {
    delete process.env.AGENTBASE_URL;
    delete process.env.AGENTBASE_API_KEY;
    process.env.XDG_CONFIG_HOME = mkdtempSync(join(tmpdir(), "agentbase-cli-"));
    assert.throws(() => settings(), CliError);

    writeConfig({ url: "http://file.example", token: "file-token" });
    assert.equal(statSync(configPath()).mode & 0o777, 0o600);
    assert.deepEqual(settings(), { url: "http://file.example", token: "file-token" });

    process.env.AGENTBASE_URL = "http://env.example";
    process.env.AGENTBASE_API_KEY = `ab_${"x".repeat(43)}`;
    assert.deepEqual(settings(), { url: "http://env.example", token: `ab_${"x".repeat(43)}` });
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  }
});

test("an installed CLI names its address in its own package, and a run from source names none", () => {
  assert.equal(packagedUrl(new URL("../../packages/cli/package.json", import.meta.url)), "https://agentbase.rift.gripe");
  assert.equal(packagedUrl(), undefined);
});

const frame = (sid: string, seq: number, kind: string, payload: object) =>
  `id: ${seq}\nevent: ${kind}\ndata: ${JSON.stringify({ session_id: sid, seq, message_id: null, kind, payload, raw: null, created_at: "2026-12-02T00:00:00Z" })}\n\n`;

test("a dropped connection resumes from the last id: no gap, no repeat (G2)", async () => {
  const sid = randomUUID();
  const seen: string[] = [];
  const stub = httpServer((req, res) => {
    seen.push(String(req.headers["last-event-id"]));
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (seen.length === 1) {
      res.end(frame(sid, 1, "message", { author: "user", text: "hi" }) + frame(sid, 2, "turn_started", {}));
    } else {
      res.end(frame(sid, 3, "session_status", { status: "stopped" }));
    }
  });
  await new Promise<void>((listening) => stub.listen(0, "127.0.0.1", listening));
  process.env.AGENTBASE_URL = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
  try {
    const seqs: number[] = [];
    await follow(sid, new AbortController().signal, (e) => {
      seqs.push(e.seq);
      return e.kind === "session_status";
    });
    assert.deepEqual(seen, ["0", "2"]);
    assert.deepEqual(seqs, [1, 2, 3]);
  } finally {
    stub.close();
    stub.closeAllConnections();
  }
});

test("chat: the first line starts a session, its own echo is not printed twice, and Ctrl-D leaves with the session running", async () => {
  const t = await setup();
  await run(["agent", "apply", EXAMPLE]);
  const child = spawn(process.execPath, [CLI, "chat", AGENT], { env: process.env, stdio: ["pipe", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (d: Buffer) => { out += d; });
  child.stderr.on("data", (d: Buffer) => { out += d; });
  const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
  try {
    await until(async () => (out.includes("> ") ? true : undefined)); // the child is reading input
    child.stdin.write("List the failing tests\n");
    const sessionId = await until(async () => (await t.db.query<{ id: string }>("SELECT id FROM sessions")).rows[0]?.id);
    await t.finishTurn(sessionId);
    // Two prompts so far: the first question, then the prompt shown when the turn went idle.
    await until(async () => ((out.split("> ").length - 1) >= 2 ? true : undefined));

    child.stdin.write("and the second one\n");
    await until(async () => ((await t.db.query("SELECT 1 FROM messages")).rows.length === 2 ? true : undefined));
    child.stdin.end();

    assert.equal(await exited, 0, out);
    assert.match(out, /left the chat; the session keeps running/);
    assert.doesNotMatch(out, new RegExp(sessionId), "the session's id is not shown");
    assert.doesNotMatch(out, /^! /m, "no request was refused");
    assert.doesNotMatch(out, /> List the failing tests|> and the second one/, "own lines are not echoed twice");
    const texts = (await t.db.query<{ text: string }>("SELECT text FROM messages ORDER BY created_at")).rows.map((r) => r.text);
    assert.deepEqual(texts, ["List the failing tests", "and the second one"]);
    assert.equal((await t.db.query<{ status: string }>("SELECT status FROM sessions")).rows[0]?.status, "running");
  } finally {
    child.kill();
    t.teardown();
  }
});

// The browser is replaced by a fake xdg-open that records the login page URL. The test then does what the person would:
// it signs up on that page, and the redirect carries the one-time code to the CLI's localhost listener.
test("login: the browser handoff ends in a saved CLI token that works, and logout revokes it (D5)", { skip: process.platform !== "linux" && "the fake opener is a Linux xdg-open" }, async () => {
  const t = await setup();
  delete process.env.AGENTBASE_API_KEY; // the person's token must be the credential under test, not the setup key
  const bin = mkdtempSync(join(tmpdir(), "agentbase-cli-"));
  const opened = join(bin, "opened.txt");
  writeFileSync(join(bin, "xdg-open"), `#!/bin/sh\nprintf '%s' "$1" > "${opened}"\n`, { mode: 0o755 });
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  try {
    const signingIn = run(["login"]);
    const page = new URL(await until(async () => (existsSync(opened) && readFileSync(opened, "utf8")) || undefined));
    const signup = await fetch(`${t.url}/signup`, {
      method: "POST",
      redirect: "manual",
      body: new URLSearchParams({
        email: "cli-test@example.com",
        password: `${randomBytes(12).toString("base64url")} and more`,
        redirect: page.searchParams.get("redirect")!,
        state: page.searchParams.get("state")!,
      }),
    });
    assert.equal(signup.status, 302);
    await fetch(signup.headers.get("location")!); // the browser follows the redirect to the CLI's listener
    await signingIn;

    assert.match(readConfig().token ?? "", /^ab_/);
    assert.match(await capture(() => run(["automation", "list"])), /no automations yet/);
    await run(["logout"]);
    assert.equal(readConfig().token, undefined);
    await assert.rejects(run(["agent", "list"]), /not signed in/);
  } finally {
    process.env.PATH = path;
    t.teardown();
  }
});

test("a missing agent or session is a clear error, and an unknown command prints usage", async () => {
  const t = await setup();
  await assert.rejects(run(["stop", randomUUID()]), /not found/);
  await assert.rejects(run(["stop", "not-a-uuid"]), /not a session id/);
  await assert.rejects(run(["frobnicate"]), /usage:/);
  t.teardown();
});

test("provider add refuses to run without a terminal, so the key is never typed where a pipe or history could keep it (P8.1 D2, L2)", async () => {
  await assert.rejects(run(["provider", "add", "e2b"]), /needs a terminal/);
});

test("member add, member list and org list work as an owner, and a bare org key is refused (P9.1 D2, D6)", async () => {
  const t = await setup();
  try {
    await assert.rejects(run(["member", "add", "dev@example.com"]), /cannot do this|HTTP 403|sign in as a person/);

    // The CLI sends whatever bearer it is given, and a CLI token is one (P1.4 D4).
    const { id } = (await t.db.query("INSERT INTO users (email, password_hash) VALUES ('boss@acme.test', 'x') RETURNING id")).rows[0] as { id: string };
    await t.db.query("INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, 'owner')", [t.org.id, id]);
    const token = newSecret();
    await t.db.query("INSERT INTO tokens (user_id, org_id, kind, token_hash, expires_at) VALUES ($1, $2, 'cli', $3, now() + interval '1 day')", [id, t.org.id, hashSecret(token)]);
    process.env.AGENTBASE_API_KEY = token;

    assert.match(await capture(() => run(["member", "add", "Dev@Example.com", "admin"])), /dev@example\.com will join as a admin when they sign up/);
    await signup(t.db, { email: "dev@example.com", password: "pw" });
    assert.match(await capture(() => run(["member", "list"])), /dev@example\.com\s+admin/);
    assert.match(await capture(() => run(["org", "list"])), /acme\s+owner/);
    await assert.rejects(run(["member", "add", "not-an-email"]), /email/i);
  } finally { t.teardown(); }
});

/** `chat` as a child process: what it has printed, a wait for text printed after a position, and lines typed on its stdin. */
function chatChild(args: string[]) {
  const child = spawn(process.execPath, [CLI, "chat", ...args], { env: process.env, stdio: ["pipe", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (d: Buffer) => { out += d; });
  child.stderr.on("data", (d: Buffer) => { out += d; });
  child.stdin.on("error", () => {}); // a line typed after the child has left is not an error of the test
  const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
  return {
    out: () => out,
    /** Waits until `text` has printed after position `from`, and returns the position just past it. */
    waitFor: (text: string, from = 0) => until(async () => {
      const at = out.indexOf(text, from);
      return at === -1 ? undefined : at + text.length;
    }),
    say: (line: string) => child.stdin.write(`${line}\n`),
    end: () => child.stdin.end(), // Ctrl-D
    exited,
    kill: () => child.kill(),
  };
}

/** A person with a CLI token in the test org, as `login` would leave one (P1.4 D4). */
async function personToken(t: Awaited<ReturnType<typeof setup>>, email: string): Promise<string> {
  const { id } = (await t.db.query("INSERT INTO users (email, password_hash) VALUES ($1, 'x') RETURNING id", [email])).rows[0] as { id: string };
  await t.db.query("INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, 'member')", [t.org.id, id]);
  const token = newSecret();
  await t.db.query("INSERT INTO tokens (user_id, org_id, kind, token_hash, expires_at) VALUES ($1, $2, 'cli', $3, now() + interval '1 day')", [id, t.org.id, hashSecret(token)]);
  return token;
}

test("bare agentbase and the chat flags parse to where the chat starts; an unknown flag is refused (P13.1 D3)", () => {
  const none = { sandbox: undefined, model: undefined };
  assert.deepEqual(parseChat([]), { ...none, full: false, start: { kind: "home" } });
  assert.deepEqual(parseChat(["-c", "--full"]), { ...none, full: true, start: { kind: "continue" } });
  assert.deepEqual(parseChat(["-r"]), { ...none, full: false, start: { kind: "resume", ref: undefined } });
  assert.deepEqual(parseChat(["--resume", "my question"]), { ...none, full: false, start: { kind: "resume", ref: "my question" } });
  assert.deepEqual(parseChat([AGENT]), { ...none, full: false, start: { kind: "automation", automation: AGENT } });
  assert.equal(parseChat([randomUUID()]).start.kind, "session");
  assert.throws(() => parseChat(["--chat"]), /unknown option --chat/);
});

test("claude opens a new session at once, or the automation it names (P14.1 D1)", () => {
  assert.deepEqual(parseClaude([]).start, { kind: "new" });
  assert.deepEqual(parseClaude([AGENT, "--model", "claude-opus-5-5"]), { full: false, sandbox: undefined, model: "claude-opus-5-5", start: { kind: "automation", automation: AGENT } });
  assert.deepEqual(parseClaude(["-c"]).start, { kind: "continue" });
});

test("--sandbox and --model are the chat's new sessions' sandbox and model, and each needs a value (P14.1 D9)", () => {
  assert.deepEqual(parseChat(["--sandbox", "freestyle-shared", "--model", "claude-haiku-5-5", AGENT]), {
    full: false, sandbox: "freestyle-shared", model: "claude-haiku-5-5", start: { kind: "automation", automation: AGENT },
  });
  assert.throws(() => parseChat(["--sandbox"]), /--sandbox needs a value/);
  assert.throws(() => parseChat(["--model", "--full"]), /--model needs a value/);
});

test("--version prints the version from the package's own file", async () => {
  assert.match(await capture(() => run(["--version"])), /^\d+\.\d+\.\d+/);
});

test("bare agentbase and the chat flags alone print usage and open no chat; the chat is `chat` or `claude` (P13.1 D3)", async () => {
  const bare = await capture(() => run([]));
  assert.match(bare, /usage:\n/);
  assert.match(bare, /agentbase chat\n/);
  assert.match(bare, /agentbase claude\n/);
  await assert.rejects(run(["-c"]), /usage:/);
});

test("inside the chat, /resume and /sessions switch sessions; the one left keeps running; /stop ends only the one on screen (P13.1 D4, D7, D8)", async () => {
  const t = await setup();
  await run(["agent", "apply", EXAMPLE]);
  process.env.AGENTBASE_API_KEY = await personToken(t, "ana@acme.test"); // titles show only to the person who started a session
  const c = chatChild([AGENT]);
  try {
    let at = await c.waitFor("type the first message for a new session on support-triage");
    c.say("first question");
    const a = await until(async () => (await t.db.query<{ id: string }>("SELECT id FROM sessions")).rows[0]?.id);
    await t.finishTurn(a);

    c.say(`/new ${AGENT}`); // /new with no name starts one with no automation (P14.1 D9)
    at = await c.waitFor("type the first message for a new session on support-triage", at);
    c.say("second question");
    const b = await until(async () => (await t.db.query<{ id: string }>("SELECT id FROM sessions WHERE id <> $1", [a])).rows[0]?.id);
    c.say("/resume question"); // both titles contain it
    at = await c.waitFor('! 2 sessions match "question": use a session id', at);
    const before = c.out().length;
    c.say("/sessions");
    at = await c.waitFor("pick a number", before);
    const row = c.out().slice(before, at).match(/(\d+)\. first question/);
    assert.ok(row, "the picker lists the first session");
    c.say(row[1]!);
    at = await c.waitFor("> first question", at); // A's history replays

    c.say("/status");
    at = await c.waitFor("status idle", at);
    c.say("/stop");
    at = await c.waitFor("use /new to start a session", at);
    c.say("/nope");
    at = await c.waitFor("! unknown command /nope", at);
    c.say("/quit");

    assert.equal(await c.exited, 0, c.out());
    assert.equal((await t.db.query<{ status: string }>("SELECT status FROM sessions WHERE id = $1", [a])).rows[0]?.status, "stopped");
    assert.equal((await t.db.query<{ status: string }>("SELECT status FROM sessions WHERE id = $1", [b])).rows[0]?.status, "running");
  } finally {
    c.kill();
    t.teardown();
  }
});

test("Ctrl-D while the picker is asking leaves the chat cleanly, and the session keeps running (P4.1 D2)", async () => {
  const t = await setup();
  await run(["agent", "apply", EXAMPLE]);
  process.env.AGENTBASE_API_KEY = await personToken(t, "ana@acme.test");
  const c = chatChild(["-r"]);
  try {
    await c.waitFor("pick a number, or Enter to stay");
    c.end();
    assert.equal(await c.exited, 0, c.out());
    assert.doesNotMatch(c.out(), /readline was closed|! /);
  } finally {
    c.kill();
    t.teardown();
  }
});

test("chat -c opens the latest session the person started; with none of their own, it starts a new one (P13.1 D3, D5)", async () => {
  const t = await setup();
  await run(["agent", "apply", EXAMPLE]);
  const children: { kill: () => void }[] = [];
  try {
    const token = await personToken(t, "ana@acme.test");
    process.env.AGENTBASE_API_KEY = token;
    const made = await fetch(`${t.url}/sessions`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ agent: AGENT, message: "earlier question" }),
    });
    const { id } = (await made.json()) as { id: string };
    await t.finishTurn(id);

    const mine = chatChild(["-c"]);
    children.push(mine);
    await mine.waitFor("> earlier question");
    mine.say("/quit");
    assert.equal(await mine.exited, 0, mine.out());

    process.env.AGENTBASE_API_KEY = await personToken(t, "ben@acme.test"); // has no session yet
    const fresh = chatChild(["-c"]);
    children.push(fresh);
    await fresh.waitFor("no session of yours yet, so this starts one");
    await fresh.waitFor("type the first message for a new session\n"); // no automation: /new with none
    fresh.say("/quit");
    assert.equal(await fresh.exited, 0, fresh.out());
  } finally {
    children.forEach((c) => c.kill());
    t.teardown();
  }
});

/** A ChatIO for the tests: what the chat wrote, whether a turn ran, echoes, lines the test types, and the rows offered to `pick`. Close ends the input. */
function fakeIO() {
  let out = "";
  const echoes: string[] = [];
  const running: boolean[] = [];
  const picks: string[][] = [];
  const typed: string[] = [];
  let choose: ((index: number | undefined) => void) | undefined;
  let wake: (() => void) | undefined;
  let closed = false;
  const io: ChatIO = {
    write: (text) => { out += text; },
    setRunning: (on) => { running.push(on); },
    prompt: () => {},
    pick: (labels) => {
      picks.push(labels);
      if (closed) return Promise.resolve(undefined);
      return new Promise<number | undefined>((resolve) => { choose = resolve; });
    },
    echo: (line) => { echoes.push(line); },
    expandHint: "ctrl+o",
    onExpand: () => {},
    lines: async function* () {
      for (;;) {
        if (closed) return;
        const next = typed.shift();
        if (next !== undefined) {
          yield next;
          continue;
        }
        await new Promise<void>((resolve) => { wake = resolve; });
      }
    },
    clear: () => {},
    close: async () => {
      closed = true;
      choose?.(undefined);
      choose = undefined;
      wake?.();
      wake = undefined;
    },
  };
  return {
    io,
    out: () => out,
    echoes,
    running,
    picks,
    say: (line: string) => { typed.push(line); wake?.(); wake = undefined; },
    /** Chooses the row at `index` of the picker that is open. */
    choose: (index: number) => { const c = choose; choose = undefined; c?.(index); },
  };
}

/** Keeps what the chat writes straight to stdout (the line it prints on leaving), so a test can read it. */
function captureStdout() {
  let text = "";
  const write = process.stdout.write;
  process.stdout.write = ((chunk: string | Uint8Array) => { text += String(chunk); return true; }) as typeof process.stdout.write;
  return { text: () => text, restore: () => { process.stdout.write = write; } };
}

test("the chat runs through a ChatIO: a turn sets running, a typed line is echoed, no id is shown, and /quit leaves with the session running (P13.1 D1, D6)", async () => {
  const t = await setup();
  await run(["agent", "apply", EXAMPLE]);
  const fake = fakeIO();
  const printed = captureStdout();
  try {
    const chatting = runChat(fake.io, { kind: "automation", automation: AGENT }, { full: false, color: false });
    fake.say("first question");
    const sid = await until(async () => (await t.db.query<{ id: string }>("SELECT id FROM sessions")).rows[0]?.id);
    await until(async () => (fake.running.includes(true) ? true : undefined));
    await t.finishTurn(sid);
    await until(async () => (fake.running.at(-1) === false ? true : undefined));
    assert.deepEqual(fake.echoes, ["first question"]);
    assert.match(fake.out(), /type the first message for a new session on support-triage/);

    fake.say("/quit");
    await chatting;
    assert.match(printed.text(), /left the chat; the session keeps running/);
    assert.doesNotMatch(fake.out() + printed.text(), new RegExp(sid), "the session's id is never shown");
    assert.doesNotMatch(fake.out(), /^! /m, "no request was refused");
  } finally {
    printed.restore();
    t.teardown();
  }
});

test("a picker is answered through pick: the row chosen opens that session, and a closed input chooses nothing and leaves (P13.1 pickers, P4.1 D2)", async () => {
  const t = await setup();
  await run(["agent", "apply", EXAMPLE]);
  process.env.AGENTBASE_API_KEY = await personToken(t, "ana@acme.test");
  const made = await fetch(`${t.url}/sessions`, {
    method: "POST",
    headers: { authorization: `Bearer ${process.env.AGENTBASE_API_KEY}`, "content-type": "application/json" },
    body: JSON.stringify({ agent: AGENT, message: "earlier question" }),
  });
  await t.finishTurn(((await made.json()) as { id: string }).id);
  const printed = captureStdout();
  try {
    const picking = fakeIO();
    const chatting = runChat(picking.io, { kind: "home" }, { full: false, color: false });
    await until(async () => (picking.picks.length > 0 ? true : undefined));
    assert.equal(picking.picks[0]?.[0], "new session", "the first row starts a new session");
    picking.choose(1);
    await until(async () => (picking.out().includes("> earlier question") ? true : undefined));
    await picking.io.close(); // Ctrl-D
    await chatting;
    assert.match(printed.text(), /left the chat; the session keeps running/);

    const closed = fakeIO();
    const leaving = runChat(closed.io, { kind: "home" }, { full: false, color: false });
    await until(async () => (closed.picks.length > 0 ? true : undefined));
    await closed.io.close(); // Ctrl-D while the picker is open chooses nothing
    await leaving;
    assert.doesNotMatch(closed.out(), /^! |^session /m, "nothing was opened");
  } finally {
    printed.restore();
    t.teardown();
  }
});

test("--plain is a chat flag and leaves the target alone (P13.1 D1)", () => {
  assert.deepEqual(parseChat(["--plain", AGENT]).start, { kind: "automation", automation: AGENT });
  assert.throws(() => parseChat(["--plane"]), /unknown option --plane/);
});

// P15.1 D8: the list shows a server by its host; connecting a server needs a terminal, so its secret field is never read from a pipe.
test("connect list shows a server by its host, and connecting one needs a terminal for its hidden field (P15.1 D8)", async () => {
  const t = await setup();
  await saveToolConnection(t.db, t.org.id, null, { connector: "mcp", account: "docs", sealed: seal(Buffer.alloc(32), "{}"), details: { host: "mcp.example.test" } });
  const out = await capture(() => run(["connect", "list"]));
  const row = out.split("\n").find((line) => line.includes("docs"));
  assert.ok(row?.includes("mcp.example.test") && row.includes("ok") && !row.includes("repos"), out);
  await assert.rejects(run(["connect", "mcp"]), /needs a terminal/);
  t.teardown();
});
