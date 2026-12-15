// The ACP adapter end to end: a scripted client drives createRpc and the adapter over streams, against a fake HTTP server. The refusals of
// design 4.3 run against real temporary git repositories.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { createInterface } from "node:readline";
import { json } from "node:stream/consumers";
import { pathToFileURL } from "node:url";
import { test, type TestContext } from "node:test";
import { Protocol } from "../config.ts";
import { Cause } from "../agent/failures.ts";
import { failure } from "./failures.ts";
import { createAdapter } from "./core/adapter.ts";
import { resolveProject, normalizeOrigin } from "./core/project.ts";
import { createRpc } from "./core/rpc.ts";
import { httpAgentServer } from "./http.ts";

const TOKEN = "owner-token";
const ORIGIN = "https://github.com/acme/shop.git";

// --- A git repository in a temporary folder ---

const git = (dir: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "-C", dir, ...args], { encoding: "utf8" }).trim();

/** A repository with one commit and origin set to an https URL. Nothing is pushed until a test says so. */
function makeRepo(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "agentbase-acp-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, "README"), "shop\n");
  git(dir, "add", "README");
  git(dir, "commit", "-q", "-m", "init");
  git(dir, "remote", "add", "origin", ORIGIN);
  return dir;
}
/** Marks the current commit as pushed, the way `git push` leaves origin's remote-tracking ref. */
const pushed = (dir: string) => git(dir, "update-ref", "refs/remotes/origin/main", "HEAD");


// --- A fake server: the agent-session routes of design 4.4 ---

interface FakeState {
  requests: number;
  created: unknown[];
  turns: string[];
  cancels: string[];
  /** The decisions the adapter posted for approval requests, in order. */
  answers: string[];
  /** The models the adapter chose with session/set_model, in order. */
  chosen: string[];
  /** The `after` of each events stream the adapter opened, in order. */
  streams: number[];
}

/** The id of the tool call the fake's "approve" and "timeout" prompts hold (P21.4). */
const REQUEST = "0123456789abcdef";
/** Short reconnect waits, so the tests run fast; the defaults are in config.ts (timeouts.streamReconnect*). */
const RECONNECT = { firstMs: 1, maxMs: 4, growth: 2, attempts: 3 };

async function fakeServer(): Promise<{ state: FakeState; url: string; close: () => Promise<void> }> {
  const state: FakeState = { requests: 0, created: [], turns: [], cancels: [], answers: [], chosen: [], streams: [] };
  /** The models the session's agent runs, as the server lists them (src/agents/claude-code/index.ts). */
  const models = [
  { id: "claude-opus-5-5", name: "Claude Opus 5.5" },
  { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
  { id: "claude-haiku-5-5", name: "Claude Haiku 5.5" },
];
  const events: { id: number; kind: string; [key: string]: unknown }[] = [];
  /** Each event names the turn it belongs to, as the server's rows do; a stream that names a turn gets only that turn's. */
  const emit = (event: { kind: string; [key: string]: unknown }) => events.push({ id: events.length + 1, turn: `t${state.turns.length}`, ...event });
  let held: Promise<void> | undefined;
  /** How many more events streams the fake drops before it ends one, as a server that restarts mid-stream does. */
  let cuts = 0;
  let release = () => {};

  const send = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };

  const server: Server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    state.requests++;
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(res, 401, { error: "refused" });
    const url = new URL(req.url ?? "/", "http://localhost");
    const body = req.method === "POST" ? await json(req) : undefined;
    const path = url.pathname;

    if (req.method === "POST" && path === "/agent-sessions") {
      state.created.push(body);
      return send(res, 200, { id: "s1", model: models[0]!.id, models });
    }
    if (req.method === "GET" && path === "/agent-sessions/s1") {
      return send(res, 200, { id: "s1", model: models[0]!.id, models });
    }
    if (req.method === "POST" && path === "/agent-sessions/s1/model") {
      const { model } = body as { model: string };
      // The server refuses an id its agent does not run, as an unprocessable input (src/api/server.ts).
      if (!models.some((m) => m.id === model)) return send(res, 422, { error: `${model} is not a model claude-code runs` });
      state.chosen.push(model);
      return send(res, 204, {});
    }
    if (req.method === "POST" && path === "/agent-sessions/s1/turns") {
      const text = (body as { text: string }).text;
      // A turn the stream lost for good ends cancelled before the next starts (a cancel from outside the client), and the server is back.
      if (cuts === Infinity) {
        emit({ kind: "turn_end", reason: "cancelled" });
        cuts = 0;
      }
      state.turns.push(text);
      if (text === "slow") {
        emit({ kind: "text", text: "working" });
        held = new Promise<void>((done) => (release = done));
      } else if (text === "approve") {
        // A tool call the hook holds: the turn waits for the answer, which the approvals route releases.
        emit({ kind: "approval_request", request: REQUEST, tool: "Bash", tool_kind: "execute", input: { command: "ls" } });
        held = new Promise<void>((done) => (release = done));
      } else if (text === "gone") {
        // The server stored an error whose code names a cause: the client gets that cause's one text (P21.5).
        emit({ kind: "error", code: "sandbox_gone", message: "the sandbox of laptop is gone; start a new session" });
      } else if (text === "restart") {
        // The server restarts mid-turn: the first stream is dropped after its first event, and the turn ends on the next one.
        emit({ kind: "text", text: "before" });
        cuts = 1;
      } else if (text === "down") {
        // The server goes away for good: every stream is dropped.
        emit({ kind: "text", text: "before" });
        cuts = Infinity;
      } else if (text === "timeout") {
        // The hook gave up on its deadline: the turn goes on, with no answer from the client.
        emit({ kind: "approval_request", request: REQUEST, tool: "Bash", tool_kind: "execute", input: { command: "ls" } });
        emit({ kind: "turn_end", reason: "end_turn" });
      } else {
        emit({ kind: "text", text: "hello" });
        emit({ kind: "turn_end", reason: "end_turn" });
      }
      return send(res, 200, { turn: `t${state.turns.length}`, state: "running" });
    }
    if (req.method === "POST" && path === "/agent-sessions/s1/cancel") {
      state.cancels.push("s1");
      emit({ kind: "turn_end", reason: "cancelled" });
      release();
      return send(res, 200, {});
    }
    if (req.method === "POST" && path === "/agent-sessions/s1/approvals") {
      const answer = body as { request: string; decision: string };
      state.answers.push(answer.decision);
      // The hook is released with the answer: the turn runs on, and ends.
      emit({ kind: "text", text: "ran" });
      emit({ kind: "turn_end", reason: "end_turn" });
      release();
      return send(res, 204, {});
    }
    if (req.method === "GET" && path === "/agent-sessions/s1/events") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      let sent = Number(url.searchParams.get("after"));
      const turn = url.searchParams.get("turn");
      state.streams.push(sent);
      const flush = () => {
        for (const event of events) {
          if (event.id > sent && (turn === null || event.turn === turn)) {
            res.write(`data: ${JSON.stringify(event)}\n\n`);
            sent = event.id;
          }
        }
      };
      flush();
      if (cuts > 0) {
        cuts -= 1;
        // Stored while no stream reads it: a reconnect after the last event read gets it, with no gap and no repeat.
        if (cuts === 0) {
          emit({ kind: "text", text: "after" });
          emit({ kind: "turn_end", reason: "end_turn" });
        }
        // The events written so far reach the adapter before the connection drops: an SSE comment frame, which carries no event, is flushed first.
        await new Promise<void>((done) => res.write(": restart\n\n", () => done()));
        return res.socket?.destroy();
      }
      if (held) await held;
      flush();
      return res.end();
    }
    return send(res, 404, { error: "no such route" });
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const { port } = server.address() as AddressInfo;
  return {
    state,
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((done) => {
        server.closeAllConnections();
        server.close(() => done());
      }),
  };
}

// --- A scripted ACP client: one adapter over two in-memory streams ---

function agent(url: string, token = TOKEN, fallbackCwd?: string) {
  const input = new PassThrough();
  const output = new PassThrough();
  const rpc = createRpc({ input, output, log: () => {} });
  const adapter = createAdapter({
    server: httpAgentServer({ url, token, machine: "laptop" }),
    reconnect: RECONNECT,
    machine: "laptop",
    policy: "ask",
    fallbackCwd,
    version: "0.0.0-test",
    log: () => {},
    notify: rpc.notify,
    request: rpc.request,
  });
  const listening = rpc.listen(adapter.handlers);
  const lines = createInterface({ input: output })[Symbol.asyncIterator]();
  return {
    send: (message: object) => input.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n"),
    next: async () => JSON.parse(String((await lines.next()).value)),
    end: () => {
      input.end();
      return listening;
    },
  };
}

/** A port nothing listens on, so a call to it fails the way a stopped server does. */
async function closedUrl(): Promise<string> {
  const probe = createServer();
  await new Promise<void>((ready) => probe.listen(0, "127.0.0.1", ready));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((done) => probe.close(() => done()));
  return `http://127.0.0.1:${port}`;
}

// --- Project resolution: each refusal, against a real repository ---

test("a folder outside any git repository starts with an empty workspace, and the client is told", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agentbase-acp-plain-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const project = await resolveProject(dir);
  assert.deepEqual(project.source, {});
  assert.deepEqual(project.notices, [`"${dir}" is not in a git repository, so this session starts with an empty workspace.`]);
});

test("a repository with no commit yet starts with an empty workspace, and the client is told", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agentbase-acp-empty-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, "init", "-q", "-b", "main");
  const project = await resolveProject(dir);
  assert.deepEqual(project.source, {});
  assert.deepEqual(project.notices, ["This repository has no commits yet, so this session starts with an empty workspace."]);
});
/** Clones a source's bundle into a new folder and returns the commit it holds at HEAD: what the sandbox gets. */
function clonedHead(t: TestContext, source: { bundle: string }): string {
  const dir = mkdtempSync(join(tmpdir(), "agentbase-acp-bundle-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "repo.bundle");
  writeFileSync(file, Buffer.from(source.bundle, "base64"));
  execFileSync("git", ["clone", "-q", file, join(dir, "work")]);
  return git(join(dir, "work"), "rev-parse", "HEAD");
}

test("a repository with no origin is sent as a bundle of its commit, so the sandbox gets the same commit", async (t) => {
  const dir = makeRepo(t);
  git(dir, "remote", "remove", "origin");
  const project = await resolveProject(dir);
  const sha = git(dir, "rev-parse", "HEAD");
  assert.ok("bundle" in project.source);
  assert.equal(project.source.base_sha, sha);
  assert.equal(clonedHead(t, project.source), sha);
});

test("a commit that is not on origin is sent as a bundle, not refused", async (t) => {
  const dir = makeRepo(t);
  const project = await resolveProject(dir);
  assert.ok("bundle" in project.source);
  assert.equal(clonedHead(t, project.source), git(dir, "rev-parse", "HEAD"));
});

test("an origin the sandbox cannot clone is not used: the commit goes as a bundle", async (t) => {
  const dir = makeRepo(t);
  git(dir, "remote", "set-url", "origin", "ftp://example.com/shop.git");
  assert.ok("bundle" in (await resolveProject(dir)).source);
  git(dir, "remote", "set-url", "origin", "https://user:secret@github.com/acme/shop.git");
  const source = (await resolveProject(dir)).source;
  assert.ok("bundle" in source, "a URL that carries a password is never sent to the server, so it is not used");
});

/** What the sandbox gets for a project: the bundle cloned at its commit, with the patch of uncommitted changes applied on top. */
function sandboxTree(t: TestContext, bundle: string, patch?: string): string {
  const dir = mkdtempSync(join(tmpdir(), "agentbase-sandbox-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "repo.bundle"), Buffer.from(bundle, "base64"));
  const work = join(dir, "work");
  execFileSync("git", ["clone", "-q", join(dir, "repo.bundle"), work]);
  if (patch !== undefined) {
    writeFileSync(join(dir, "work.patch"), Buffer.from(patch, "base64"));
    execFileSync("git", ["-C", work, "apply", "--binary", join(dir, "work.patch")]);
  }
  return work;
}

test("uncommitted changes are in the sandbox: the last commit, with a patch on top that includes new files", async (t) => {
  const dir = makeRepo(t);
  writeFileSync(join(dir, "README"), "changed\n");
  writeFileSync(join(dir, "notes.txt"), "new file\n");
  const project = await resolveProject(dir);
  assert.ok("bundle" in project.source, "the patch goes with the exact commit, so the sandbox gets a bundle, not origin");
  assert.ok(project.patch !== undefined);
  const work = sandboxTree(t, project.source.bundle, project.patch);
  assert.equal(readFileSync(join(work, "README"), "utf8"), "changed\n");
  assert.equal(readFileSync(join(work, "notes.txt"), "utf8"), "new file\n");
  assert.deepEqual(project.notices, ["Your uncommitted changes are in the sandbox on top of the last commit."]);
});

test("ignored files and secret-named files never go to the sandbox, and the client is told which were left out", async (t) => {
  const dir = makeRepo(t);
  writeFileSync(join(dir, ".gitignore"), "build/\n");
  git(dir, "add", ".gitignore");
  git(dir, "commit", "-q", "-m", "ignore build");
  mkdirSync(join(dir, "build"));
  writeFileSync(join(dir, "build", "out.js"), "x\n");
  writeFileSync(join(dir, ".env"), "LOCAL=1\n");
  writeFileSync(join(dir, "scratch.txt"), "draft\n");
  const project = await resolveProject(dir);
  assert.ok("bundle" in project.source);
  const work = sandboxTree(t, project.source.bundle, project.patch);
  assert.equal(readFileSync(join(work, "scratch.txt"), "utf8"), "draft\n");
  assert.throws(() => readFileSync(join(work, ".env")), "a secret-named file is not in the sandbox");
  assert.throws(() => readFileSync(join(work, "build", "out.js")), "an ignored file is not in the sandbox");
  assert.ok(project.notices.includes("Left out of the sandbox because their names are secrets: .env."));
});

test("a file whose change holds a credential is left out, the other changes still go, and the client is told the file and the kind", async (t) => {
  const dir = makeRepo(t);
  writeFileSync(join(dir, "config.txt"), "token=sk-ant-oat01-abcdefghijklmnopqrstuvwxyz0123\n");
  writeFileSync(join(dir, "notes.txt"), "plain notes\n");
  const project = await resolveProject(dir);
  assert.ok("bundle" in project.source);
  const work = sandboxTree(t, project.source.bundle, project.patch);
  assert.equal(readFileSync(join(work, "notes.txt"), "utf8"), "plain notes\n");
  assert.throws(() => readFileSync(join(work, "config.txt")), "the file with the credential is not in the sandbox");
  assert.deepEqual(project.notices, [
    "Left out of the sandbox because their changes contain a secret: config.txt (Anthropic API key, OpenAI API key). Remove the secret, then start the thread again.",
    "Your uncommitted changes are in the sandbox on top of the last commit.",
  ]);
});

test("a repository whose changes are only secret-named files sends no patch, and the client is told what was left out", async (t) => {
  const dir = makeRepo(t);
  writeFileSync(join(dir, ".env"), "LOCAL=1\n");
  const project = await resolveProject(dir);
  assert.equal(project.patch, undefined);
  assert.deepEqual(project.notices, ["Left out of the sandbox because their names are secrets: .env."]);
});

test("a clean, pushed repository resolves to its origin and the cwd inside it", async (t) => {
  const dir = makeRepo(t);
  pushed(dir);
  assert.deepEqual(await resolveProject(dir), { root: dir, source: { repo: ORIGIN }, subdir: "", notices: [] });
  mkdirSync(join(dir, "sub", "deep"), { recursive: true });
  assert.equal((await resolveProject(join(dir, "sub", "deep"))).subdir, join("sub", "deep"));
});

test("an scp-style origin is written as https, and a URL the sandbox cannot clone is not normalized", () => {
  assert.equal(normalizeOrigin("git@github.com:acme/shop.git"), ORIGIN);
  assert.equal(normalizeOrigin("ssh://git@example.com/acme/shop.git"), "ssh://git@example.com/acme/shop.git");
  assert.equal(normalizeOrigin("file:///srv/shop.git"), undefined);
});

// --- The adapter over the wire ---

test("initialize answers the newest version it implements, and makes no call to the server", async (t) => {
  const fake = await fakeServer();
  t.after(fake.close);
  const client = agent(fake.url);
  t.after(() => client.end());

  client.send({ id: 1, method: "initialize", params: { protocolVersion: 99, clientCapabilities: { fs: { readTextFile: true } }, clientInfo: { name: "any-client", version: "1" } } });
  const reply = await client.next();

  assert.equal(reply.result.protocolVersion, 1);
  assert.equal(reply.result.agentInfo.title, "agentbase · laptop");
  assert.equal(reply.result.agentCapabilities.loadSession, true);
  assert.deepEqual(reply.result.authMethods, []);
  assert.equal(fake.state.requests, 0);
});

test("session/new starts a session from the pushed commit, and says what it did not start", async (t) => {
  const repo = makeRepo(t);
  pushed(repo);
  const fake = await fakeServer();
  t.after(fake.close);
  const client = agent(fake.url);
  t.after(() => client.end());

  client.send({ id: 2, method: "session/new", params: { cwd: repo, mcpServers: [{ name: "github" }] } });
  const notice = await client.next();
  assert.equal(notice.method, "session/update");
  assert.match(notice.params.update.content.text, /^Did not start 1 MCP server\(s\) from the client/);
  assert.deepEqual(await client.next(), {
    jsonrpc: "2.0",
    id: 2,
    result: {
      sessionId: "s1",
      models: {
        currentModelId: "claude-opus-5-5",
        availableModels: [
          { modelId: "claude-opus-5-5", name: "Claude Opus 5.5" },
          { modelId: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
          { modelId: "claude-haiku-5-5", name: "Claude Haiku 5.5" },
        ],
      },
      configOptions: [
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: "claude-opus-5-5",
          options: [
            { value: "claude-opus-5-5", name: "Claude Opus 5.5" },
            { value: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
            { value: "claude-haiku-5-5", name: "Claude Haiku 5.5" },
          ],
        },
      ],
    },
  });
  assert.deepEqual(fake.state.created, [{ machine: "laptop", policy: "ask", repo: ORIGIN, subdir: "" }]);
});

test("session/load reattaches to a session the server holds: its stored text is replayed before the answer, and a prompt goes on from it", async (t) => {
  const repo = makeRepo(t);
  pushed(repo);
  const fake = await fakeServer();
  t.after(fake.close);
  const first = agent(fake.url);
  t.after(() => first.end());
  first.send({ id: 1, method: "session/new", params: { cwd: repo, mcpServers: [] } });
  const { sessionId } = (await first.next()).result;
  first.send({ id: 2, method: "session/prompt", params: { sessionId, prompt: [{ type: "text", text: "hi" }] } });
  assert.equal((await first.next()).params.update.content.text, "hello");
  assert.deepEqual(await first.next(), { jsonrpc: "2.0", id: 2, result: { stopReason: "end_turn" } });

  // A new adapter process, as after a restart: it knows nothing of the session until the client loads it.
  const second = agent(fake.url);
  t.after(() => second.end());
  second.send({ id: 3, method: "session/load", params: { sessionId, cwd: repo, mcpServers: [] } });
  assert.equal((await second.next()).params.update.content.text, "hello", "the stored text is replayed");
  const loaded = await second.next();
  assert.equal(loaded.id, 3);
  assert.equal(loaded.result.sessionId, sessionId);
  assert.equal(loaded.result.models.currentModelId, "claude-opus-5-5");
  assert.equal(loaded.result.models.availableModels.length, 3);
  assert.equal(loaded.result.configOptions[0].id, "model");

  second.send({ id: 4, method: "session/prompt", params: { sessionId, prompt: [{ type: "text", text: "again" }] } });
  assert.equal((await second.next()).params.update.content.text, "hello");
  assert.deepEqual(await second.next(), { jsonrpc: "2.0", id: 4, result: { stopReason: "end_turn" } });
  assert.deepEqual(fake.state.turns, ["hi", "again"]);
});

test("session/set_config_option chooses the model the way session/set_model does, answers with the option, and refuses an unknown option", async (t) => {
  const repo = makeRepo(t);
  pushed(repo);
  const fake = await fakeServer();
  t.after(fake.close);
  const client = agent(fake.url);
  t.after(() => client.end());
  client.send({ id: 1, method: "session/new", params: { cwd: repo, mcpServers: [] } });
  const { sessionId } = (await client.next()).result;

  client.send({ id: 2, method: "session/set_config_option", params: { sessionId, configId: "model", value: "claude-sonnet-5-5" } });
  const answer = await client.next();
  assert.deepEqual(answer.result.configOptions[0].currentValue, "claude-sonnet-5-5");
  assert.deepEqual(answer.result.configOptions[0].options.map((o: { value: string }) => o.value), [
    "claude-opus-5-5",
    "claude-sonnet-5-5",
    "claude-haiku-5-5",
  ]);
  assert.deepEqual(fake.state.chosen, ["claude-sonnet-5-5"]);

  client.send({ id: 3, method: "session/set_config_option", params: { sessionId, configId: "effort", value: "high" } });
  assert.equal((await client.next()).error.code, Protocol.rpc.invalidParams);
  assert.deepEqual(fake.state.chosen, ["claude-sonnet-5-5"], "an unknown option chooses nothing");
});

test("session/set_model chooses a model the agent runs, and the server refuses one it does not", async (t) => {
  const repo = makeRepo(t);
  pushed(repo);
  const fake = await fakeServer();
  t.after(fake.close);
  const client = agent(fake.url);
  t.after(() => client.end());
  client.send({ id: 1, method: "session/new", params: { cwd: repo, mcpServers: [] } });
  const { sessionId } = (await client.next()).result;

  client.send({ id: 2, method: "session/set_model", params: { sessionId, modelId: "claude-haiku-5-5" } });
  assert.deepEqual(await client.next(), { jsonrpc: "2.0", id: 2, result: {} });
  assert.deepEqual(fake.state.chosen, ["claude-haiku-5-5"]);

  client.send({ id: 3, method: "session/set_model", params: { sessionId, modelId: "gpt-6.1-terra" } });
  const refused = await client.next();
  assert.equal(refused.error.code, Protocol.rpc.invalidParams);
  assert.equal(refused.error.message, "gpt-6.1-terra is not a model claude-code runs");
  assert.deepEqual(fake.state.chosen, ["claude-haiku-5-5"], "a refused model is not chosen");
});

test("no adapter error carries -32000 for a model either", async (t) => {
  const repo = makeRepo(t);
  pushed(repo);
  const fake = await fakeServer();
  t.after(fake.close);
  const client = agent(fake.url);
  t.after(() => client.end());
  client.send({ id: 1, method: "session/new", params: { cwd: repo, mcpServers: [] } });
  const { sessionId } = (await client.next()).result;
  client.send({ id: 2, method: "session/set_model", params: { sessionId, modelId: "no-such-model" } });
  assert.notEqual((await client.next()).error.code, -32000);
});

test("--cwd: a session started from a folder that is no repository uses the pinned repository; from a repository, its own", async (t) => {
  const pinned = makeRepo(t);
  pushed(pinned);
  const outside = mkdtempSync(join(tmpdir(), "agentbase-acp-outside-"));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  const fake = await fakeServer();
  t.after(fake.close);
  const client = agent(fake.url, TOKEN, pinned);
  t.after(() => client.end());

  client.send({ id: 1, method: "session/new", params: { cwd: outside, mcpServers: [] } });
  assert.deepEqual((await client.next()).result.sessionId, "s1");
  assert.deepEqual(fake.state.created[0], { machine: "laptop", policy: "ask", repo: ORIGIN, subdir: "" });

  const other = makeRepo(t);
  pushed(other);
  git(other, "remote", "set-url", "origin", "https://github.com/acme/other.git");
  client.send({ id: 2, method: "session/new", params: { cwd: other, mcpServers: [] } });
  await client.next();
  assert.equal((fake.state.created[1] as { repo?: string }).repo, "https://github.com/acme/other.git", "a cwd inside a repository wins over the pinned one");
});

test("a prompt goes up as text: links under the project become relative paths, embedded context is scanned", async (t) => {
  const repo = makeRepo(t);
  pushed(repo);
  const fake = await fakeServer();
  t.after(fake.close);
  const client = agent(fake.url);
  t.after(() => client.end());
  client.send({ id: 1, method: "session/new", params: { cwd: repo, mcpServers: [] } });
  await client.next();

  const secret = `sk-ant-${"a".repeat(30)}`;
  client.send({
    id: 2,
    method: "session/prompt",
    params: {
      sessionId: "s1",
      prompt: [
        { type: "text", text: "Fix the bug" },
        { type: "resource_link", uri: pathToFileURL(join(repo, "src", "app.ts")).href, name: "app.ts" },
        { type: "resource", resource: { uri: "file:///elsewhere/notes.md", text: `key ${secret}` } },
      ],
    },
  });
  assert.equal((await client.next()).params.update.content.text, "hello");
  assert.deepEqual(await client.next(), { jsonrpc: "2.0", id: 2, result: { stopReason: "end_turn" } });

  const [sent] = fake.state.turns;
  assert.match(sent, /^Fix the bug\n\n@src\/app\.ts\n\n<context uri="file:\/\/\/elsewhere\/notes\.md">\nkey \[redacted: Anthropic API key\]\n<\/context>$/);
  assert.doesNotMatch(sent, /sk-ant-/);
});

test("session/cancel ends the turn as cancelled, not as an error", async (t) => {
  const repo = makeRepo(t);
  pushed(repo);
  const fake = await fakeServer();
  t.after(fake.close);
  const client = agent(fake.url);
  t.after(() => client.end());
  client.send({ id: 1, method: "session/new", params: { cwd: repo, mcpServers: [] } });
  await client.next();

  client.send({ id: 2, method: "session/prompt", params: { sessionId: "s1", prompt: [{ type: "text", text: "slow" }] } });
  assert.equal((await client.next()).params.update.content.text, "working");
  client.send({ method: "session/cancel", params: { sessionId: "s1" } });

  assert.deepEqual(await client.next(), { jsonrpc: "2.0", id: 2, result: { stopReason: "cancelled" } });
  assert.deepEqual(fake.state.cancels, ["s1"]);
});

// --- Approvals (P21.4): the client decides; only allow_once lets the tool call run, anything else is a deny ---

/** A session with one prompt that holds a tool call for the client. Returns the permission request the client receives. */
async function awaitingApproval(t: TestContext, prompt: string) {
  const repo = makeRepo(t);
  pushed(repo);
  const fake = await fakeServer();
  t.after(fake.close);
  const client = agent(fake.url);
  t.after(() => client.end());
  client.send({ id: 1, method: "session/new", params: { cwd: repo, mcpServers: [] } });
  await client.next();
  client.send({ id: 2, method: "session/prompt", params: { sessionId: "s1", prompt: [{ type: "text", text: prompt }] } });
  const ask = await client.next();
  return { fake, client, ask };
}

test("a tool call the hook holds is asked of the client with two options; allow_once lets it run, and the turn ends", async (t) => {
  const { fake, client, ask } = await awaitingApproval(t, "approve");

  assert.equal(ask.method, "session/request_permission");
  assert.equal(ask.params.sessionId, "s1");
  assert.deepEqual(ask.params.toolCall, { toolCallId: REQUEST, title: "Bash", kind: "execute", rawInput: { command: "ls" } });
  assert.deepEqual(ask.params.options.map((o: { optionId: string; kind: string }) => [o.optionId, o.kind]), [["allow_once", "allow_once"], ["reject_once", "reject_once"]]);

  client.send({ id: ask.id, result: { outcome: { outcome: "selected", optionId: "allow_once" } } });
  assert.equal((await client.next()).params.update.content.text, "ran");
  assert.deepEqual(await client.next(), { jsonrpc: "2.0", id: 2, result: { stopReason: "end_turn" } });
  assert.deepEqual(fake.state.answers, ["allow"]);
});

test("reject_once denies the tool call; the turn goes on and ends", async (t) => {
  const { fake, client, ask } = await awaitingApproval(t, "approve");
  client.send({ id: ask.id, result: { outcome: { outcome: "selected", optionId: "reject_once" } } });
  assert.equal((await client.next()).params.update.content.text, "ran");
  assert.deepEqual(await client.next(), { jsonrpc: "2.0", id: 2, result: { stopReason: "end_turn" } });
  assert.deepEqual(fake.state.answers, ["deny"]);
});

test("a cancelled answer is a deny, and so is an option the request did not offer", async (t) => {
  const cancelled = await awaitingApproval(t, "approve");
  cancelled.client.send({ id: cancelled.ask.id, result: { outcome: { outcome: "cancelled" } } });
  await cancelled.client.next();
  await cancelled.client.next();
  assert.deepEqual(cancelled.fake.state.answers, ["deny"]);

  const unknown = await awaitingApproval(t, "approve");
  unknown.client.send({ id: unknown.ask.id, result: { outcome: { outcome: "selected", optionId: "allow_always" } } });
  await unknown.client.next();
  await unknown.client.next();
  assert.deepEqual(unknown.fake.state.answers, ["deny"]);
});

test("a client that goes away without answering is a deny, and the turn still ends", async (t) => {
  const { fake, client } = await awaitingApproval(t, "approve");
  void client.end();
  assert.equal((await client.next()).params.update.content.text, "ran");
  assert.deepEqual(await client.next(), { jsonrpc: "2.0", id: 2, result: { stopReason: "end_turn" } });
  assert.deepEqual(fake.state.answers, ["deny"]);
});

test("when the hook gave up on its deadline, the turn ends without an answer, and the adapter posts none", async (t) => {
  const { fake, client } = await awaitingApproval(t, "timeout");
  assert.deepEqual(await client.next(), { jsonrpc: "2.0", id: 2, result: { stopReason: "end_turn" } });
  assert.deepEqual(fake.state.answers, []);
});

test("a folder outside any repository starts a session with an empty workspace, and the client is told", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agentbase-acp-plain-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fake = await fakeServer();
  t.after(fake.close);
  const client = agent(fake.url);
  t.after(() => client.end());

  client.send({ id: 1, method: "session/new", params: { cwd: dir, mcpServers: [] } });
  const notice = await client.next();
  assert.equal(notice.method, "session/update");
  assert.match(notice.params.update.content.text, /is not in a git repository, so this session starts with an empty workspace/);
  assert.equal((await client.next()).result.sessionId, "s1");
  assert.deepEqual(fake.state.created, [{ machine: "laptop", policy: "ask", subdir: "" }]);
});
test("no adapter error carries -32000, the ACP authentication-required code, for any cause", () => {
  for (const cause of Cause.options) {
    assert.notEqual(failure(cause, "laptop", "claude").code, -32000, `${cause} must not be sent as -32000`);
  }
});

test("a server that is not running is one text, and so is a refused token", async (t) => {
  const repo = makeRepo(t);
  pushed(repo);
  const down = agent(await closedUrl());
  t.after(() => down.end());
  down.send({ id: 1, method: "session/new", params: { cwd: repo, mcpServers: [] } });
  assert.deepEqual((await down.next()).error, {
    code: Protocol.rpc.internal,
    message: "agentbase is not running. Start it: systemctl --user start agentbase",
  });

  const fake = await fakeServer();
  t.after(fake.close);
  const wrong = agent(fake.url, "not-the-token");
  t.after(() => wrong.end());
  wrong.send({ id: 1, method: "session/new", params: { cwd: repo, mcpServers: [] } });
  assert.equal((await wrong.next()).error.message, "The agentbase token was refused. Run: agentbase init");
});

test("an error the server stored under a cause's code is that cause's one text, for the machine it names", async (t) => {
  const repo = makeRepo(t);
  pushed(repo);
  const fake = await fakeServer();
  t.after(fake.close);
  const client = agent(fake.url);
  t.after(() => client.end());
  client.send({ id: 1, method: "session/new", params: { cwd: repo, mcpServers: [] } });
  const { sessionId } = (await client.next()).result;
  client.send({ id: 2, method: "session/prompt", params: { sessionId, prompt: [{ type: "text", text: "gone" }] } });
  assert.deepEqual((await client.next()).error, {
    code: Protocol.rpc.internal,
    message: 'The sandbox for "laptop" was removed. Start a new thread.',
  });
});

test("a stream cut by a server restart is reconnected after the last event read: the turn ends, with no gap and no repeat", async (t) => {
  const repo = makeRepo(t);
  pushed(repo);
  const fake = await fakeServer();
  t.after(fake.close);
  const client = agent(fake.url);
  t.after(() => client.end());
  client.send({ id: 1, method: "session/new", params: { cwd: repo, mcpServers: [] } });
  const { sessionId } = (await client.next()).result;
  client.send({ id: 2, method: "session/prompt", params: { sessionId, prompt: [{ type: "text", text: "restart" }] } });
  assert.equal((await client.next()).params.update.content.text, "before");
  assert.equal((await client.next()).params.update.content.text, "after");
  assert.deepEqual(await client.next(), { jsonrpc: "2.0", id: 2, result: { stopReason: "end_turn" } });
  assert.deepEqual(fake.state.streams, [0, 1], "the reconnect starts after the one event read");
  assert.deepEqual(fake.state.turns, ["restart"], "the turn is not sent again");
});

test("a server that stays away past the reconnect attempts is the server_down text, not the stream's own error", async (t) => {
  const repo = makeRepo(t);
  pushed(repo);
  const fake = await fakeServer();
  t.after(fake.close);
  const client = agent(fake.url);
  t.after(() => client.end());
  client.send({ id: 1, method: "session/new", params: { cwd: repo, mcpServers: [] } });
  const { sessionId } = (await client.next()).result;
  client.send({ id: 2, method: "session/prompt", params: { sessionId, prompt: [{ type: "text", text: "down" }] } });
  assert.equal((await client.next()).params.update.content.text, "before");
  assert.deepEqual((await client.next()).error, { code: Protocol.rpc.internal, message: failure(Cause.enum.server_down, "laptop").message });
  assert.equal(fake.state.streams.length, RECONNECT.attempts + 1);
});

test("a prompt follows only its own turn: the end of an earlier turn whose stream was lost does not end it", async (t) => {
  const repo = makeRepo(t);
  pushed(repo);
  const fake = await fakeServer();
  t.after(fake.close);
  const client = agent(fake.url);
  t.after(() => client.end());
  client.send({ id: 1, method: "session/new", params: { cwd: repo, mcpServers: [] } });
  const { sessionId } = (await client.next()).result;
  client.send({ id: 2, method: "session/prompt", params: { sessionId, prompt: [{ type: "text", text: "down" }] } });
  assert.equal((await client.next()).params.update.content.text, "before");
  assert.equal((await client.next()).error.message, failure(Cause.enum.server_down, "laptop").message);

  // The lost turn ends cancelled after the client last read; the next prompt gets its own text and end, not that one.
  client.send({ id: 3, method: "session/prompt", params: { sessionId, prompt: [{ type: "text", text: "hi" }] } });
  assert.equal((await client.next()).params.update.content.text, "hello");
  assert.deepEqual(await client.next(), { jsonrpc: "2.0", id: 3, result: { stopReason: "end_turn" } });
});
