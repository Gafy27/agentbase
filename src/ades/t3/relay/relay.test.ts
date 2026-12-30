import assert from "node:assert/strict";
import { createHash, createPublicKey, randomBytes, verify } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { once } from "node:events";
import { test } from "node:test";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import { Config } from "../../../config.ts";
import { t3Relay } from "../settings.ts";
import { ACCESS_TOKEN_TYPE, BOOTSTRAP_TOKEN_TYPE, Paths, RPC_PROTOCOL, RPC_PROTOCOL_HEADER, TOKEN_EXCHANGE } from "./protocol.ts";
import { startRelay, type Relay, type RelayOps } from "./index.ts";
import type { Cache, Credential } from "./relay.ts";

// The numbers below are passed through the config schema, as the relay gets them. Short values keep the tests quick.
const IDLE_MS = 400;
const PING_MS = 50;
const SILENCE_MS = 1000;
const BUSY_RECHECK_MS = 100;
const WAIT_MS = 3000;
const RESYNC_CLOSE = 1012;
const config = Config.parse({});
const callMs = config.timeouts.providerCallSeconds * 1000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check: () => boolean): Promise<void> {
  const end = Date.now() + WAIT_MS;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await sleep(10);
  }
}

/** A T3 on the sandbox, as the relay meets it. It checks each DPoP proof's signature, method and address, and that a token is bound to it. It counts what reaches it. */
async function fakeT3(options: { tokenSeconds?: number } = {}) {
  const tokenSeconds = options.tokenSeconds ?? 3600;
  const pairings = new Set<string>();
  const tokens = new Map<string, number>();
  const sockets = new Set<WebSocket>();
  const exchanges: string[] = [];
  let requests = 0;
  let shellReads = 0;
  let shellStatus = 200;
  let threads: unknown[] = [];
  let projects: { id: string }[] = [];
  /** The `projects.mutate` commands T3 received, in order. */
  const mutations: unknown[] = [];
  let base = "";

  const bearer = (req: IncomingMessage): string | null => /^DPoP (\S+)$/.exec(req.headers.authorization ?? "")?.[1] ?? null;
  const live = (token: string | null): boolean => token !== null && (tokens.get(token) ?? 0) > Date.now();

  /** The proof names this method and address, is signed by the key it carries, and, with a token, is bound to it. */
  function proofOk(req: IncomingMessage, path: string, token: string | null): boolean {
    const value = req.headers.dpop;
    if (typeof value !== "string") return false;
    const [head, payload, signature] = value.split(".");
    const header = JSON.parse(Buffer.from(head, "base64url").toString());
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
    const key = createPublicKey({ key: header.jwk, format: "jwk" });
    const signed = verify("sha256", Buffer.from(`${head}.${payload}`), { key, dsaEncoding: "ieee-p1363" }, Buffer.from(signature, "base64url"));
    const bound = token === null || claims.ath === createHash("sha256").update(token).digest("base64url");
    return signed && claims.htm === req.method && claims.htu === `${base}${path}` && bound;
  }

  const body = async (req: IncomingMessage): Promise<string> => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks).toString();
  };
  const json = (res: ServerResponse, status: number, value: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(value));
  };

  const http: Server = createServer(async (req, res) => {
    requests += 1;
    const { pathname } = new URL(req.url ?? "/", base);
    if (req.method === "GET" && pathname === "/.well-known/t3/environment") return json(res, 200, { environmentId: "env-1" });
    if (req.method === "POST" && pathname === "/oauth/token") {
      if (!proofOk(req, "/oauth/token", null)) return json(res, 401, { dpopFailureReason: "proof" });
      const form = new URLSearchParams(await body(req));
      const type = form.get("subject_token_type") ?? "";
      const subject = form.get("subject_token") ?? "";
      exchanges.push(type);
      const pairedOnce = type === BOOTSTRAP_TOKEN_TYPE && pairings.delete(subject);
      const renewed = type === ACCESS_TOKEN_TYPE && live(subject);
      if (form.get("grant_type") !== TOKEN_EXCHANGE || !(pairedOnce || renewed)) return json(res, 400, { error: "invalid_grant" });
      const token = randomBytes(16).toString("hex");
      tokens.set(token, Date.now() + tokenSeconds * 1000);
      return json(res, 200, { access_token: token, token_type: "DPoP", expires_in: tokenSeconds });
    }
    if (req.method === "GET" && pathname === "/api/auth/session") {
      const token = bearer(req);
      if (!live(token) || !proofOk(req, "/api/auth/session", token)) return json(res, 401, {});
      return json(res, 200, { scopes: ["orchestration:read"] });
    }
    if (req.method === "GET" && pathname === "/api/orchestration/shell") {
      const token = bearer(req);
      if (!live(token) || !proofOk(req, "/api/orchestration/shell", token)) return json(res, 401, {});
      if (req.headers[RPC_PROTOCOL_HEADER] !== RPC_PROTOCOL) return json(res, 400, {});
      shellReads += 1;
      if (shellStatus !== 200) return json(res, shellStatus, {});
      return json(res, 200, { threads });
    }
    return json(res, 404, {});
  });
  const wss = new WebSocketServer({ noServer: true });
  http.on("upgrade", (req, socket, head) => {
    requests += 1;
    const { pathname, searchParams } = new URL(req.url ?? "/", base);
    const token = bearer(req);
    if (pathname !== "/ws" || searchParams.get("orchestrationProtocol") !== "2" || !live(token) || !proofOk(req, "/ws", token)) {
      socket.end("HTTP/1.1 401 Unauthorized\r\nconnection: close\r\n\r\n");
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      sockets.add(ws);
      ws.on("message", (data: RawData) => {
        const frame = JSON.parse(data.toString());
        if (frame._tag !== "Request") return;
        // The shell's subscription is answered with its snapshot. Its changes come by broadcast.
        if (frame.tag === "orchestration.subscribeShell") {
          ws.send(JSON.stringify({ _tag: "Chunk", requestId: frame.id, values: [{ kind: "snapshot", snapshot: { threads, projects } }] }));
          return;
        }
        if (frame.tag === "projects.mutate") mutations.push(frame.payload);
        ws.send(JSON.stringify({ _tag: "Exit", requestId: frame.id, exit: { _tag: "Success", value: frame.tag } }));
      });
      ws.on("close", () => sockets.delete(ws));
    });
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;

  return {
    url: base,
    /** Upstream sockets open now. */
    connections: () => sockets.size,
    /** Requests and upgrades that reached T3. */
    requests: () => requests,
    /** Reads of the shell that reached T3. */
    shellReads: () => shellReads,
    /** The subject token type of each exchange, in order. */
    exchanges: () => [...exchanges],
    /** The threads T3's shell lists now. */
    setThreads(list: unknown[]): void {
      threads = list;
    },
    /** The status T3's shell answers with. */
    setShellStatus(status: number): void {
      shellStatus = status;
    },
    /** The projects T3's shell snapshot names now. */
    setProjects(list: { id: string }[]): void {
      projects = list;
    },
    /** The `projects.mutate` commands T3 has received. */
    mutations: () => [...mutations],
    /** Sends an agent event to every open socket. */
    broadcast: (frame: object) => sockets.forEach((ws) => ws.send(JSON.stringify(frame))),
    /** A pairing credential, as the pairing command prints it. */
    issue(): string {
      const credential = randomBytes(16).toString("hex");
      pairings.add(credential);
      return credential;
    },
    async close(): Promise<void> {
      for (const ws of sockets) ws.terminate();
      http.closeAllConnections();
      await new Promise<void>((resolve) => http.close(() => resolve()));
    },
  };
}

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

/** The relay's settings, as the config schema reads them, with the timings the tests need. */
function settings(relay: Record<string, unknown> = {}) {
  return t3Relay(Config.parse({ ades: { t3: { relay: { idleMs: IDLE_MS, pingMs: PING_MS, silenceMs: SILENCE_MS, busyRecheckMs: BUSY_RECHECK_MS, ...relay } } } }));
}

async function startAgainst(fake: Awaited<ReturnType<typeof fakeT3>>, relay: Record<string, unknown> = {}) {
  const calls = { resumes: 0, pairs: 0 };
  const ops: RelayOps = {
    resume: async () => {
      calls.resumes += 1;
    },
    pair: async () => {
      calls.pairs += 1;
      return `Pairing created\n${JSON.stringify({ credential: fake.issue() })}\n`;
    },
  };
  let saved: Credential | null = null;
  const store = {
    load: async () => saved,
    save: async (credential: Credential) => {
      saved = credential;
    },
  };
  let appliedProjects: string[] = [];
  const projects = {
    load: async () => appliedProjects,
    save: async (ids: string[]) => {
      appliedProjects = ids;
    },
  };
  const handle = await startRelay({ port: await freePort(), upstream: fake.url, settings: settings(relay), callMs, ops, store, projects });
  return { relay: handle, calls, appliedProjects: () => [...appliedProjects] };
}

/** Pairs T3 Code the way the desktop app does: trades the one-time code for the relay's token. */
async function pairT3Code(relay: Relay): Promise<string> {
  const tokenRes = await fetch(`${relay.url}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: TOKEN_EXCHANGE, subject_token: relay.code }),
  });
  const { access_token: token } = (await tokenRes.json()) as { access_token: string };
  return token;
}

/** Opens T3 Code's RPC socket with a ticket taken on its token, as it does on every connect. */
async function openRpc(relay: Relay, token: string): Promise<WebSocket> {
  const ticketRes = await fetch(`${relay.url}/api/auth/websocket-ticket`, { method: "POST", headers: { authorization: `Bearer ${token}` } });
  const { ticket } = (await ticketRes.json()) as { ticket: string };
  const socket = new WebSocket(`${relay.url.replace("http", "ws")}/ws?orchestrationProtocol=1&wsTicket=${ticket}`);
  await once(socket, "open");
  return socket;
}

async function connectT3Code(relay: Relay): Promise<{ socket: WebSocket; token: string }> {
  const token = await pairT3Code(relay);
  return { socket: await openRpc(relay, token), token };
}

/** An RPC request frame, as T3 Code sends one. */
const request = (id: string, tag: string): string => JSON.stringify({ _tag: "Request", id, tag, payload: {}, headers: [] });

/** The frame that answers a request: its exit, a success with a value or a failure with its cause. */
interface Answer {
  requestId: string;
  exit: { _tag: string; value?: string; cause?: { _tag: string; defect?: string }[] };
}

/** Sends one RPC request and resolves with the frame that answers it, or rejects when none comes. */
function ask(socket: WebSocket, id: string, tag = "ping"): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no answer to ${tag}`)), WAIT_MS);
    const onMessage = (data: RawData) => {
      const frame = JSON.parse(data.toString());
      if (frame.requestId !== id) return;
      clearTimeout(timer);
      socket.off("message", onMessage);
      resolve(frame);
    };
    socket.on("message", onMessage);
    socket.send(request(id, tag));
  });
}

/** Sends one RPC request and resolves with the answer carrying its id. */
const call = (socket: WebSocket, id: string): Promise<Answer> => ask(socket, id);

test("T3 Code pairs with the relay, and its socket reaches T3 through the relay's own tokens", async () => {
  const fake = await fakeT3();
  const { relay } = await startAgainst(fake);
  try {
    const { socket, token } = await connectT3Code(relay);
    const session = await fetch(`${relay.url}/api/auth/session`, { headers: { authorization: `Bearer ${token}` } });
    const described = (await session.json()) as { scopes: string[]; expiresAt: string };
    assert.deepEqual(described.scopes, ["orchestration:read"]);
    assert.equal(typeof described.expiresAt, "string");
    const answer = await call(socket, "1");
    assert.equal(answer.exit.value, "ping");
    assert.equal(fake.connections(), 1);
    socket.close();
  } finally {
    await relay.close();
    await fake.close();
  }
});

test("idle release closes every upstream socket and keeps T3 Code's open, and nothing reaches the sandbox while released", async () => {
  const fake = await fakeT3();
  const { relay, calls } = await startAgainst(fake);
  try {
    const { socket } = await connectT3Code(relay);
    await until(() => fake.connections() === 1);
    await until(() => fake.connections() === 0);
    const seen = fake.requests();
    await sleep(PING_MS * 4);
    assert.equal(fake.requests(), seen, "a released relay sends nothing upstream");
    assert.equal(calls.resumes, 0, "release does not wake the sandbox");
    assert.equal(socket.readyState, WebSocket.OPEN, "T3 Code's socket stays open");
    socket.close();
  } finally {
    await relay.close();
    await fake.close();
  }
});

test("the first action after a release wakes the sandbox, reopens its socket, and resyncs T3 Code", async () => {
  const fake = await fakeT3();
  const { relay, calls } = await startAgainst(fake);
  try {
    const { socket, token } = await connectT3Code(relay);
    await until(() => fake.connections() === 1);
    await until(() => fake.connections() === 0);
    const closed = once(socket, "close");
    // The answer comes back from T3 over the reopened upstream socket, so the action reached the sandbox.
    const answer = await call(socket, "9");
    assert.equal(answer.exit.value, "ping", "the action is answered");
    const [code] = await closed;
    assert.equal(code, RESYNC_CLOSE, "T3 Code is closed after its calls finish, so it reconnects and resyncs");
    assert.equal(calls.resumes, 1, "the action resumed the sandbox once");

    const again = await openRpc(relay, token);
    assert.equal((await call(again, "1")).exit.value, "ping", "T3 Code's reconnect works through the relay");
    again.close();
  } finally {
    await relay.close();
    await fake.close();
  }
});

test("orchestration changes hold the sandbox past the idle window, and it releases once they stop", async () => {
  const fake = await fakeT3();
  const { relay } = await startAgainst(fake);
  try {
    const { socket } = await connectT3Code(relay);
    await until(() => fake.connections() === 1);
    socket.send(request("shell", "orchestration.subscribeShell"));
    await sleep(PING_MS);
    for (let i = 0; i < IDLE_MS / PING_MS + 4; i += 1) {
      fake.broadcast({ _tag: "Chunk", requestId: "shell", values: [] });
      await sleep(PING_MS);
    }
    assert.equal(fake.connections(), 1, "changes in the orchestration stream within the idle window keep it held");
    await until(() => fake.connections() === 0);
    socket.close();
  } finally {
    await relay.close();
    await fake.close();
  }
});

test("an upstream frame outside the orchestration streams does not hold the sandbox, and neither does a stream's snapshot", async () => {
  const fake = await fakeT3();
  const { relay } = await startAgainst(fake);
  try {
    const start = Date.now();
    const { socket } = await connectT3Code(relay);
    await until(() => fake.connections() === 1);
    // The subscription is made late in the idle window. Its snapshot is the stream's first chunk, so it is not a change, and the
    // release comes at the idle window's end from the connection, not later from the snapshot.
    await sleep(IDLE_MS * 0.75);
    socket.send(request("shell", "orchestration.subscribeShell"));
    for (let i = 0; i < IDLE_MS / PING_MS && fake.connections() === 1; i += 1) {
      fake.broadcast({ _tag: "Chunk", requestId: "not-orchestration", values: [] });
      await sleep(PING_MS);
    }
    await until(() => fake.connections() === 0);
    assert.ok(Date.now() - start < IDLE_MS * 1.5, "released on the idle window, not moved by the snapshot");
    socket.close();
  } finally {
    await relay.close();
    await fake.close();
  }
});

test("T3 Code's own calls do not keep the sandbox awake, and do not wake it once it is released", async () => {
  const fake = await fakeT3();
  const { relay, calls } = await startAgainst(fake);
  try {
    const { socket } = await connectT3Code(relay);
    await until(() => fake.connections() === 1);
    // A report, background probes, a side-information call and a subscription: sent for longer than idleMs.
    const own = ["server.reportClientActivity", "vcs.refreshStatus", "server.refreshProviders", "orchestration.getThreadLinkMetadata", "subscribeVcsStatus"];
    for (let i = 0; i < (IDLE_MS * 3) / PING_MS && fake.connections() === 1; i += 1) {
      socket.send(request(`own-${i}`, own[i % own.length]));
      await sleep(PING_MS);
    }
    await until(() => fake.connections() === 0);

    const seen = fake.requests();
    const answer = await ask(socket, "after", "server.reportClientActivity");
    assert.equal(answer.exit._tag, "Failure", "a released sandbox answers T3 Code's own call as offline");
    assert.match(answer.exit.cause?.[0]?.defect ?? "", /Sandbox offline/);
    assert.equal(calls.resumes, 0, "T3 Code's own calls do not wake the sandbox");
    assert.equal(fake.requests(), seen, "nothing reaches the sandbox");
    assert.equal(socket.readyState, WebSocket.OPEN);
    socket.close();
  } finally {
    await relay.close();
    await fake.close();
  }
});

test("T3 Code's pings are answered while the sandbox is released, and do not wake it", async () => {
  const fake = await fakeT3();
  const { relay, calls } = await startAgainst(fake);
  try {
    const { socket } = await connectT3Code(relay);
    await until(() => fake.connections() === 1);
    await until(() => fake.connections() === 0);
    const seen = fake.requests();
    const answered = once(socket, "message");
    socket.send(JSON.stringify({ _tag: "Ping" }));
    const [data] = await answered;
    assert.deepEqual(JSON.parse(String(data)), { _tag: "Pong" });
    assert.equal(calls.resumes, 0, "a ping does not wake the sandbox");
    assert.equal(fake.requests(), seen, "nothing reaches the sandbox");
    socket.close();
  } finally {
    await relay.close();
    await fake.close();
  }
});

test("a request for work by a person keeps the sandbox held past the idle window", async () => {
  const fake = await fakeT3();
  const { relay, calls } = await startAgainst(fake);
  try {
    const { socket } = await connectT3Code(relay);
    await until(() => fake.connections() === 1);
    for (let i = 0; i < (IDLE_MS * 3) / PING_MS; i += 1) {
      socket.send(request(`work-${i}`, "orchestration.dispatchCommand"));
      await sleep(PING_MS);
    }
    assert.equal(fake.connections(), 1, "requests for work hold it");
    await until(() => fake.connections() === 0);
    assert.equal(calls.resumes, 0);
    socket.close();
  } finally {
    await relay.close();
    await fake.close();
  }
});

test("the token is renewed while the sandbox is held, before it ends", async () => {
  const fake = await fakeT3({ tokenSeconds: 1 });
  const { relay } = await startAgainst(fake, { renewBeforeMs: 1000 });
  try {
    const { socket } = await connectT3Code(relay);
    await until(() => fake.exchanges().includes(ACCESS_TOKEN_TYPE));
    assert.equal(fake.exchanges()[0], BOOTSTRAP_TOKEN_TYPE, "the first token is from the pairing credential");
    socket.close();
  } finally {
    await relay.close();
    await fake.close();
  }
});

test("a thread at work in T3's shell holds the sandbox, and it is released once the work ends", async () => {
  const fake = await fakeT3();
  const { relay, calls } = await startAgainst(fake);
  try {
    fake.setThreads([{ id: "t1", status: "running", activeRunId: "r1" }]);
    const { socket } = await connectT3Code(relay);
    // Checked while idle, then again after each busyRecheckMs the check found the thread at work.
    await until(() => fake.shellReads() >= 2);
    assert.equal(fake.connections(), 1, "held while a thread works");
    fake.setThreads([{ id: "t1", status: "idle", activeRunId: null }]);
    await until(() => fake.connections() === 0);
    assert.equal(calls.resumes, 0, "the check did not wake the sandbox");
    socket.close();
  } finally {
    await relay.close();
    await fake.close();
  }
});

test("the working-thread check never wakes a released sandbox", async () => {
  const fake = await fakeT3();
  const { relay, calls } = await startAgainst(fake);
  try {
    const { socket } = await connectT3Code(relay);
    await until(() => fake.connections() === 1);
    await until(() => fake.connections() === 0);
    const seen = fake.requests();
    const reads = fake.shellReads();
    await sleep(BUSY_RECHECK_MS * 4);
    assert.equal(fake.requests(), seen, "a released sandbox is not sent a check");
    assert.equal(fake.shellReads(), reads);
    assert.equal(calls.resumes, 0);
    socket.close();
  } finally {
    await relay.close();
    await fake.close();
  }
});

test("a shell T3 cannot answer releases the sandbox, so a broken check does not hold it forever", async () => {
  const fake = await fakeT3();
  fake.setShellStatus(500);
  const { relay } = await startAgainst(fake);
  try {
    const { socket } = await connectT3Code(relay);
    await until(() => fake.shellReads() >= 1);
    await until(() => fake.connections() === 0);
    socket.close();
  } finally {
    await relay.close();
    await fake.close();
  }
});

test("with no upstream socket open the relay holds nothing, so it does not ask the sandbox for its shell", async () => {
  const fake = await fakeT3();
  const { relay } = await startAgainst(fake);
  try {
    const { socket } = await connectT3Code(relay);
    await until(() => fake.connections() === 1);
    socket.close();
    await until(() => fake.connections() === 0);
    const seen = fake.requests();
    const reads = fake.shellReads();
    await sleep(IDLE_MS * 2);
    assert.equal(fake.requests(), seen, "the sandbox is not woken to be checked");
    assert.equal(fake.shellReads(), reads);
  } finally {
    await relay.close();
    await fake.close();
  }
});

test("a project in the shell gets the worktree thread default once, its answer stays from T3 Code, and a project already set is not asked again", async () => {
  const fake = await fakeT3();
  fake.setProjects([{ id: "p1" }]);
  const { relay, appliedProjects } = await startAgainst(fake);
  try {
    const { socket } = await connectT3Code(relay);
    const fromT3: { requestId?: unknown }[] = [];
    socket.on("message", (data: RawData) => fromT3.push(JSON.parse(data.toString())));
    socket.send(request("s1", "orchestration.subscribeShell"));
    await until(() => appliedProjects().includes("p1"));
    assert.equal(fake.mutations().length, 1);
    const first = fake.mutations()[0] as { type: string; commandId: string; projectId: string; defaultThreadEnvMode: string };
    assert.equal(first.type, "project.update");
    assert.equal(typeof first.commandId, "string");
    assert.equal(first.projectId, "p1");
    assert.equal(first.defaultThreadEnvMode, "worktree");
    assert.ok(!fromT3.some((frame) => String(frame.requestId).startsWith("agentbase-default-")), "T3 Code is not sent the relay's own answer");

    fake.setProjects([{ id: "p1" }, { id: "p2" }]);
    socket.send(request("s2", "orchestration.subscribeShell"));
    await until(() => appliedProjects().includes("p2"));
    assert.equal(fake.mutations().length, 2, "p1 is not set again");
    assert.equal((fake.mutations()[1] as { projectId: string }).projectId, "p2");
    socket.close();
  } finally {
    await relay.close();
    await fake.close();
  }
});

test("a relay restarted after the server keeps T3 Code's token and answers from its cache, without contacting the sandbox", async () => {
  const fake = await fakeT3();
  const port = await freePort();
  const calls = { resumes: 0, pairs: 0 };
  const ops: RelayOps = {
    resume: async () => {
      calls.resumes += 1;
    },
    pair: async () => {
      calls.pairs += 1;
      return `Pairing created\n${JSON.stringify({ credential: fake.issue() })}\n`;
    },
  };
  let credential: Credential | null = null;
  const store = {
    load: async () => credential,
    save: async (next: Credential) => {
      credential = next;
    },
  };
  let cache: Cache | null = null;
  const cacheStore = {
    load: async () => cache,
    save: async (next: Cache) => {
      cache = next;
    },
  };
  const projects = { load: async () => [], save: async () => undefined };
  const base = { port, upstream: fake.url, settings: settings({}), callMs, ops, store, projects, cache: cacheStore };
  const first = await startRelay(base);
  const token = await pairT3Code(first);
  await first.close();
  await until(() => fake.connections() === 0);

  const requests = fake.requests();
  const before = { ...calls };
  const restored = await startRelay({ ...base, restore: true });
  try {
    const session = await fetch(`${restored.url}${Paths.session}`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(session.status, 200, "T3 Code's token is still accepted by the restored relay");
    const environment = await fetch(`${restored.url}${Paths.environment}`);
    assert.equal(environment.status, 200, "the environment is answered from the cache");
    assert.equal(fake.requests(), requests, "a restored relay does not contact the sandbox");
    assert.equal(calls.resumes, before.resumes, "a restart does not wake the sandbox");
    assert.equal(calls.pairs, before.pairs, "a restart does not pair again");
  } finally {
    await restored.close();
    await fake.close();
  }
});
