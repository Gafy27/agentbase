import assert from "node:assert/strict";
import { createHash, createPublicKey, randomBytes, verify } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { once } from "node:events";
import { test } from "node:test";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import { Config } from "../../../config.ts";
import { ACCESS_TOKEN_TYPE, BOOTSTRAP_TOKEN_TYPE, TOKEN_EXCHANGE } from "./protocol.ts";
import { startRelay, type Relay, type RelayOps } from "./index.ts";
import type { Credential } from "./relay.ts";

// The numbers below are passed through the config schema, as the relay gets them. Short values keep the tests quick.
const IDLE_MS = 400;
const PING_MS = 50;
const SILENCE_MS = 1000;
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
        if (frame._tag === "Request") ws.send(JSON.stringify({ _tag: "Exit", requestId: frame.id, exit: { _tag: "Success", value: frame.tag } }));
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
    /** The subject token type of each exchange, in order. */
    exchanges: () => [...exchanges],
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
  return Config.parse({ ades: { t3: { relay: { idleMs: IDLE_MS, pingMs: PING_MS, silenceMs: SILENCE_MS, ...relay } } } }).ades.t3.relay;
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
  const handle = await startRelay({ port: await freePort(), upstream: fake.url, settings: settings(relay), callMs, ops, store });
  return { relay: handle, calls };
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

/** Sends one RPC request and resolves with the answer carrying its id. */
function call(socket: WebSocket, id: string): Promise<{ exit: { value: string } }> {
  return new Promise((resolve) => {
    const onMessage = (data: RawData) => {
      const frame = JSON.parse(data.toString());
      if (frame.requestId !== id) return;
      socket.off("message", onMessage);
      resolve(frame);
    };
    socket.on("message", onMessage);
    socket.send(JSON.stringify({ _tag: "Request", id, tag: "ping", payload: {}, headers: [] }));
  });
}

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

test("agent events hold the sandbox past the idle window, and it releases once they stop", async () => {
  const fake = await fakeT3();
  const { relay } = await startAgainst(fake);
  try {
    const { socket } = await connectT3Code(relay);
    await until(() => fake.connections() === 1);
    for (let i = 0; i < IDLE_MS / PING_MS + 4; i += 1) {
      fake.broadcast({ _tag: "Chunk", requestId: "0", values: [] });
      await sleep(PING_MS);
    }
    assert.equal(fake.connections(), 1, "events within the idle window keep it held");
    await until(() => fake.connections() === 0);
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
