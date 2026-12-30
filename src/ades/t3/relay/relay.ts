// One relay: a server on 127.0.0.1 that T3 Code pairs with, and the connection it holds to T3 on one sandbox. Its state is in the
// closures below; startRelay is the only export. The module doc (index.ts) says what the relay does and what it leaves out.

import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import { z } from "zod";
import { RANDOM_BYTES } from "../../../config.ts";
import type { RelaySettings } from "../settings.ts";
import { newKey, proof } from "./dpop.ts";
import { ACCESS_TOKEN_TYPE, BOOTSTRAP_TOKEN_TYPE, DEFAULT_TOKEN_SCOPE, dieExit, PONG, JsonObject, LOCAL_QUERY, parsePairingOutput, Paths, Refusal, RPC_PROTOCOL, RPC_PROTOCOL_HEADER, Shell, TOKEN_EXCHANGE, TokenAnswer, TokenForm } from "./protocol.ts";
import { countWorking, isOrchestrationStream, isUserAction } from "./classify.ts";
import { projectDefaultFrame, projectIdsIn } from "./projects.ts";

const LOOPBACK = "127.0.0.1";
/** The form field the relay names itself by in a token exchange. It is for T3's log, not a credential. */
const CLIENT_LABEL = "agentbase relay";
const MS_PER_SECOND = 1000;
const MS_PER_MINUTE = 60 * MS_PER_SECOND;
const NORMAL_CLOSE = 1000;
const GOING_AWAY_CLOSE = 1001;
/** A message from T3 Code that the sandbox did not answer for. */
const OFFLINE_CLOSE = 1011;
/** T3 Code reconnects on this close, and resyncs. */
const RESYNC_CLOSE = 1012;
const OFFLINE_REASON = "Sandbox offline: resume the sandbox, or use Open in T3 Code";
/** The answer for a request the sandbox did not take, with why. */
const offline = (err: unknown): string => `${OFFLINE_REASON} (${err instanceof Error ? err.message : "T3 did not answer"})`;

/** Request headers the relay does not send on. The credential is the relay's own; the body's length is what is sent; `accept-encoding` keeps the answer uncompressed, so it can be read whole. */
const REQUEST_DROP = new Set(["host", "connection", "keep-alive", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade", "content-length", "accept-encoding", "authorization", "dpop"]);
/** Answer headers the relay does not pass on. The body is read whole and sent as it was decoded. */
const RESPONSE_DROP = new Set(["connection", "keep-alive", "transfer-encoding", "upgrade", "content-encoding", "content-length"]);

/** What the relay keeps to talk to T3 on the sandbox: the key its proofs are made with, its token, and when the token ends (unix ms). */
export const Credential = z.object({ key: z.string().min(1), token: z.string().min(1).nullable(), expiresAt: z.number() });
export type Credential = z.output<typeof Credential>;

/**
 * What a restart needs to keep T3 Code connected without the sandbox: the upstream it was reached at, T3's descriptor and session (what
 * T3 Code is shown while the sandbox sleeps), and the client tokens the relay gave T3 Code (unix ms, by token).
 */
export const Cache = z.object({ upstream: z.string().min(1), descriptor: JsonObject, session: JsonObject, clients: z.record(z.string(), z.number()) });
export type Cache = z.output<typeof Cache>;

/** What the relay asks of the sandbox: resume it when the user acts while it sleeps, and run the pairing command, whose output holds a credential. */
export interface RelayOps {
  resume(): Promise<void>;
  pair(): Promise<string>;
}

interface RelayOptions {
  port: number;
  /** The sandbox's published URL. T3 checks each proof against it. */
  upstream: string;
  settings: RelaySettings;
  /** How long one call to T3 may take, in milliseconds. */
  callMs: number;
  ops: RelayOps;
  /** Where the credential is kept between starts. */
  store: { load(): Promise<Credential | null>; save(credential: Credential): Promise<void> };
  /** Where the ids of the projects whose default the relay has set are kept between starts (projects.ts). */
  projects: { load(): Promise<string[]>; save(ids: string[]): Promise<void> };
  /** Where the cache (see Cache) is kept, so a restart can restore the relay. Absent: nothing is kept. */
  cache?: { load(): Promise<Cache | null>; save(cache: Cache): Promise<void> };
  /** Starts from the cache, released, without contacting the sandbox: a relay restored after the server restarted. */
  restore?: boolean;
}

export interface Relay {
  /** The address the desktop app pairs with. */
  readonly url: string;
  /** The one-time code the desktop app trades at `url` for the relay's own token. */
  readonly code: string;
  /**
   * Releases the sandbox at once, as an idle release does, for a sandbox the user or the idle check paused: the upstream sockets close and the
   * ticker stops, so nothing reaches the sandbox until T3 Code acts. The downstream sockets stay open.
   */
  sleep(): void;
  close(): Promise<void>;
}

/** A downstream socket (T3 Code's) and the upstream socket held for it. */
interface Pipe {
  down: WebSocket;
  up: WebSocket | null;
  params: URLSearchParams;
  /** RPC requests sent upstream whose answers have not come back. */
  pending: Set<string>;
  /** The orchestration streams open upstream, by request id, with the chunks each has had: its first chunk is the snapshot. */
  streams: Map<string, number>;
  /** Set by a wake: the downstream socket closes once `pending` is empty, or at `deadline`, so T3 Code resyncs. */
  resync: boolean;
  deadline: number;
  /** When upstream last sent anything. A socket silent for longer than silenceMs is dead. */
  heard: number;
  /** This socket's messages, handled one at a time, in order. */
  queue: Promise<void>;
  /** Project-default requests the relay sent upstream, by request id, with the project each one sets (projects.ts). */
  defaults: Map<string, string>;
}

const Id = z.union([z.string(), z.number()]);
/** An RPC frame. Only the fields the relay reads are checked; the rest passes through as it came. */
const Frame = z.looseObject({ _tag: z.string(), id: Id.optional(), requestId: Id.optional(), tag: z.string().optional(), payload: z.unknown().optional() });

/** The RPC frames in one message: a single object, or a batch. A frame that does not parse is skipped, and so is binary. */
function frames(data: RawData, binary: boolean): z.output<typeof Frame>[] {
  if (binary) return [];
  let json: unknown;
  try {
    json = JSON.parse(data.toString());
  } catch {
    return [];
  }
  return (Array.isArray(json) ? json : [json]).flatMap((frame) => {
    const parsed = Frame.safeParse(frame);
    return parsed.success ? [parsed.data] : [];
  });
}

/** Equal strings, compared in time that does not depend on where they differ. */
function same(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function sendText(res: ServerResponse, status: number, text: string): void {
  res.writeHead(status, { "content-type": "text/plain" });
  res.end(text);
}

/** Drops the entries whose end has passed, so a long-lived relay does not keep every token it ever gave. */
function prune(entries: Map<string, number>): void {
  const now = Date.now();
  for (const [key, expiresAt] of entries) if (expiresAt <= now) entries.delete(key);
}

function refuse(socket: Duplex, status: number, text: string): void {
  socket.end(`HTTP/1.1 ${status} ${text}\r\nconnection: close\r\n\r\n`);
}

/** Starts the relay: pairs with T3 (or renews the stored token), reads what T3 Code is shown while the sandbox sleeps, and listens. */
export async function startRelay(options: RelayOptions): Promise<Relay> {
  const { port, upstream, settings, callMs, ops, store, projects: projectStore } = options;
  const base = `http://${LOOPBACK}:${port}`;
  const pairingMs = settings.pairingTtlMinutes * MS_PER_MINUTE;
  const clientTokenMs = settings.clientTokenSeconds * MS_PER_SECOND;
  const ticketMs = settings.ticketSeconds * MS_PER_SECOND;
  const restoring = options.restore === true;
  const cache = options.cache ?? { load: async () => null, save: async () => undefined };

  let credential: Credential = (await store.load()) ?? { key: newKey(), token: null, expiresAt: 0 };
  // A restored relay needs its saved cache and a credential that was paired before; it is refused without them.
  const saved = restoring ? await cache.load() : null;
  if (restoring && (saved === null || credential.token === null)) throw new Error("no saved relay state to restore");
  let authorizing: Promise<void> | null = null;
  let waking: Promise<void> | null = null;
  let descriptor: z.output<typeof JsonObject> | null = saved?.descriptor ?? null;
  let session: z.output<typeof JsonObject> | null = saved?.session ?? null;
  /** The one-time code the desktop app gets in the link. */
  const code = { value: randomBytes(RANDOM_BYTES).toString("hex"), expiresAt: Date.now() + pairingMs, spent: false };
  /** The tokens the relay gave T3 Code, and the tickets for its sockets: each with when it ends. */
  const clientTokens = new Map<string, number>(Object.entries(saved?.clients ?? {}));
  const tickets = new Map<string, number>();
  const pipes = new Set<Pipe>();
  /** The projects whose default the relay has set (projects.ts), kept with the store so a restart does not set them again. */
  const applied = new Set<string>(await projectStore.load());

  /**
   * The last user action (a request for work from T3 Code, or a write over HTTP) and the last orchestration state change. Only these two
   * reset the idle clock: T3 Code's own calls and its pings do not, so they cannot hold the sandbox awake.
   */
  let lastUser = Date.now();
  let lastState = Date.now();
  /** When the last check found an agent at work. The next check waits busyRecheckMs after it. */
  let lastBusy: number | null = null;
  /** The check in flight, if any: a tick does not start another. */
  let checking: Promise<void> | null = null;
  // A restored relay starts released: the sandbox is asleep, and nothing reaches it until T3 Code acts.
  let released = restoring;
  let ticker: NodeJS.Timeout | null = null;

  /**
   * Saves the cache (see Cache) after a change to what a restart needs. A failed save is logged, and the relay keeps running on what it has.
   */
  function persist(): void {
    if (descriptor === null || session === null) return;
    prune(clientTokens);
    cache.save({ upstream, descriptor, session, clients: Object.fromEntries(clientTokens) }).catch((err: unknown) => {
      console.log(`t3 relay on port ${port}: could not save its state: ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  const token = (): string => {
    if (credential.token === null) throw new Error("T3 on the sandbox gave no session");
    return credential.token;
  };
  /** The headers that authorize one upstream request. A fresh proof for each. */
  const upstreamAuth = (method: string, url: string): Record<string, string> => {
    const value = token();
    return { authorization: `DPoP ${value}`, dpop: proof(credential.key, method, url, value) };
  };

  /** One token exchange at T3: `subject` (a pairing credential, or a token to renew) for a DPoP token bound to the stored key. */
  async function exchange(subject: string, subjectType: string): Promise<{ token: string; expiresAt: number }> {
    const url = upstream + Paths.token;
    const res = await fetch(url, {
      method: "POST",
      headers: { dpop: proof(credential.key, "POST", url), "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: TOKEN_EXCHANGE,
        subject_token: subject,
        subject_token_type: subjectType,
        requested_token_type: ACCESS_TOKEN_TYPE,
        client_label: CLIENT_LABEL,
      }),
      signal: AbortSignal.timeout(callMs),
    });
    if (!res.ok) {
      const refusal = Refusal.safeParse(await res.json().catch(() => ({})));
      const reason = refusal.success ? (refusal.data.dpopFailureReason ?? refusal.data.code ?? refusal.data.error ?? "refused") : "refused";
      throw new Error(`token exchange: HTTP ${res.status} (${reason})`);
    }
    const answer = TokenAnswer.parse(await res.json());
    return { token: answer.access_token, expiresAt: Date.now() + answer.expires_in * MS_PER_SECOND };
  }

  /** Renews the token when it is due (exchanging it for a new one), or pairs again when that fails. Runs one at a time. */
  function authorize(): Promise<void> {
    if (credential.token !== null && credential.expiresAt - Date.now() > settings.renewBeforeMs) return Promise.resolve();
    authorizing ??= (async () => {
      const renewed = credential.token === null ? null : await exchange(credential.token, ACCESS_TOKEN_TYPE).catch(() => null);
      const fresh = renewed ?? (await exchange(parsePairingOutput(await ops.pair()), BOOTSTRAP_TOKEN_TYPE));
      credential = { ...credential, token: fresh.token, expiresAt: fresh.expiresAt };
      await store.save(credential);
    })().finally(() => {
      authorizing = null;
    });
    return authorizing;
  }

  /** Reads the descriptor and the session from T3, so T3 Code can be answered while the sandbox sleeps. Only called while it is awake. */
  async function refreshCache(): Promise<void> {
    const environment = await fetch(upstream + Paths.environment, { signal: AbortSignal.timeout(callMs) });
    if (!environment.ok) throw new Error(`${Paths.environment}: HTTP ${environment.status}`);
    descriptor = JsonObject.parse(await environment.json());
    await authorize();
    const url = upstream + Paths.session;
    const res = await fetch(url, { headers: upstreamAuth("GET", url), signal: AbortSignal.timeout(callMs) });
    if (!res.ok) throw new Error(`${Paths.session}: HTTP ${res.status}`);
    session = JsonObject.parse(await res.json());
    persist();
  }

  function startTicker(): void {
    ticker ??= setInterval(tick, settings.pingMs);
  }

  function stopTicker(): void {
    if (ticker !== null) clearInterval(ticker);
    ticker = null;
  }

  /** Closes every upstream socket, and keeps the downstream ones open. Nothing is sent upstream until the next action. */
  function release(): void {
    released = true;
    stopTicker();
    for (const pipe of pipes) {
      const up = pipe.up;
      pipe.up = null;
      up?.close(NORMAL_CLOSE);
    }
  }

  /**
   * Runs every pingMs while the sandbox is held. Once idle, it asks T3 whether an agent works and releases the sandbox if none does. Either
   * way it pings each held socket, drops a silent one, and renews the token when due, so a sandbox with an agent at work stays reachable.
   */
  function tick(): void {
    const now = Date.now();
    // TEMP DEBUG: which idle condition holds the sandbox. Remove after testing.
    console.log(`[debug] port ${port} tick: sinceUser=${now - lastUser}ms sinceState=${now - lastState}ms idleMs=${settings.idleMs} released=${released} checking=${checking !== null} openUp=${[...pipes].filter((p) => p.up?.readyState === WebSocket.OPEN).length}/${pipes.size} lastBusy=${lastBusy === null ? "none" : `${now - lastBusy}ms`}`);
    if (checking === null && now - Math.max(lastUser, lastState) >= settings.idleMs) {
      checking = releaseWhenIdle().finally(() => {
        checking = null;
      });
    }
    for (const pipe of pipes) {
      if (pipe.up?.readyState !== WebSocket.OPEN) continue;
      if (now - pipe.heard >= settings.silenceMs) pipe.up.terminate();
      else pipe.up.ping();
    }
    // A failed renewal is retried, and reported, by the next action that needs the token.
    authorize().catch(() => undefined);
  }

  /** T3's shell, read while the sandbox is held: the request T3 Code makes for its threads. */
  async function readShell(): Promise<z.output<typeof Shell>> {
    await authorize();
    const url = upstream + Paths.shell;
    const res = await fetch(url, { headers: { ...upstreamAuth("GET", url), [RPC_PROTOCOL_HEADER]: RPC_PROTOCOL }, signal: AbortSignal.timeout(callMs) });
    if (!res.ok) throw new Error(`${Paths.shell}: HTTP ${res.status}`);
    return Shell.parse(await res.json());
  }

  /**
   * Releases the sandbox once no user action or state change came for idleMs and no agent works. The shell is read only while an upstream
   * socket is open, so the sandbox is held and the read does not wake it; with none open, there is nothing held to release, and a read
   * could wake a sandbox the provider has paused. Activity that arrives during the check cancels the release, as it is in use. A shell
   * that cannot be read releases the sandbox, as InstaADE's does: a check that never answers must not hold it forever.
   */
  async function releaseWhenIdle(): Promise<void> {
    const holding = [...pipes].some((pipe) => pipe.up?.readyState === WebSocket.OPEN);
    if (holding && lastBusy !== null && Date.now() - lastBusy < settings.busyRecheckMs) return;
    const mark = { user: lastUser, state: lastState };
    let working = 0;
    if (holding) {
      try {
        working = countWorking(await readShell());
      } catch (err) {
        console.log(`t3 relay on port ${port}: no check of T3's threads (${err instanceof Error ? err.message : String(err)}); releasing`);
      }
    }
    if (working > 0) {
      lastBusy = Date.now();
      console.log(`t3 relay on port ${port}: held: ${working} threads working`);
      return;
    }
    if (lastUser !== mark.user || lastState !== mark.state) return;
    release();
    console.log(`t3 relay on port ${port}: released`);
  }

  /** A user action while the sandbox is released: resumes it, reopens the upstream socket of every downstream one, and resyncs them. */
  function wake(): Promise<void> {
    waking ??= doWake().finally(() => {
      waking = null;
    });
    return waking;
  }

  async function doWake(): Promise<void> {
    await ops.resume();
    await authorize();
    await refreshCache();
    released = false;
    startTicker();
    for (const pipe of pipes) {
      if (pipe.down.readyState !== WebSocket.OPEN) continue;
      try {
        await openUp(pipe);
      } catch {
        closeOffline(pipe.down);
        continue;
      }
      pipe.resync = true;
      pipe.deadline = Date.now() + settings.drainMs;
      setTimeout(() => {
        pipe.deadline = 0;
        maybeResync(pipe);
      }, settings.drainMs).unref();
    }
  }

  /** Opens the upstream socket for a downstream one, with a fresh proof for this upgrade. Its messages come back through fromUp. */
  async function openUp(pipe: Pipe): Promise<void> {
    await authorize();
    const query = new URLSearchParams(pipe.params);
    for (const name of LOCAL_QUERY) query.delete(name);
    query.set("orchestrationProtocol", RPC_PROTOCOL);
    const target = `${upstream.replace(/^http/, "ws")}${Paths.socket}?${query}`;
    const up = new WebSocket(target, { headers: upstreamAuth("GET", target), handshakeTimeout: callMs });
    const opened = new Promise<void>((resolve, reject) => {
      up.once("open", () => resolve());
      up.once("error", reject);
    });
    // Each failure ends in a close, which handles the socket. This listener keeps an error from ending the process.
    up.on("error", () => undefined);
    pipe.up = up;
    pipe.heard = Date.now();
    up.on("pong", () => {
      pipe.heard = Date.now();
    });
    up.on("message", (data, binary) => fromUp(pipe, data, binary));
    up.on("close", () => {
      if (pipe.up !== up) return;
      pipe.up = null;
      if (pipe.down.readyState === WebSocket.OPEN) pipe.down.close(RESYNC_CLOSE, "upstream closed");
    });
    await opened;
  }

  /**
   * Forwards what T3 sends. Only a change in an orchestration stream holds the sandbox: its snapshot, and the answers, do not. The answers
   * to the relay's own project-default requests are not forwarded: T3 Code did not ask for them. A shell snapshot names the projects the
   * relay has not set the default on yet, and it asks for those (projects.ts).
   */
  function fromUp(pipe: Pipe, data: RawData, binary: boolean): void {
    const now = Date.now();
    pipe.heard = now;
    const sent = frames(data, binary);
    const kept = new Set<object>();
    for (const frame of sent) {
      if (frame.requestId === undefined) continue;
      const id = String(frame.requestId);
      if (frame._tag === "Exit" && pipe.defaults.has(id)) {
        settleDefault(pipe, id, (frame as { exit?: { _tag?: unknown } }).exit?._tag === "Success");
        kept.add(frame);
        continue;
      }
      if (frame._tag === "Exit") {
        pipe.pending.delete(id);
        pipe.streams.delete(id);
      }
      const seen = pipe.streams.get(id);
      if (frame._tag === "Chunk" && seen !== undefined) {
        if (seen > 0) {
          lastState = now;
          console.log(`[debug] port ${port} state chunk: stream=${id} chunk#${seen}`); // TEMP DEBUG
        }
        pipe.streams.set(id, seen + 1);
      }
      if (frame._tag === "Chunk") offerDefaults(pipe, projectIdsIn((frame as { values?: unknown }).values));
    }
    if (kept.size === 0) {
      if (pipe.down.readyState === WebSocket.OPEN) pipe.down.send(data, { binary });
    } else {
      const rest = sent.filter((frame) => !kept.has(frame));
      if (rest.length > 0 && pipe.down.readyState === WebSocket.OPEN) pipe.down.send(JSON.stringify(rest.length === 1 ? rest[0] : rest));
    }
    maybeResync(pipe);
  }

  /** Asks T3 to set the project default on each project the shell names that the relay has not set it on, once per socket at a time. */
  function offerDefaults(pipe: Pipe, projectIds: string[]): void {
    if (pipe.up?.readyState !== WebSocket.OPEN) return;
    const asking = new Set(pipe.defaults.values());
    for (const projectId of projectIds) {
      if (applied.has(projectId) || asking.has(projectId)) continue;
      const requestId = `agentbase-default-${randomBytes(RANDOM_BYTES).toString("hex")}`;
      pipe.defaults.set(requestId, projectId);
      asking.add(projectId);
      pipe.up.send(projectDefaultFrame(requestId, projectId));
    }
  }

  /** The answer to a project-default request: a success marks the project, and a failure is asked again at the next snapshot. */
  function settleDefault(pipe: Pipe, requestId: string, succeeded: boolean): void {
    const projectId = pipe.defaults.get(requestId);
    pipe.defaults.delete(requestId);
    if (projectId === undefined) return;
    if (!succeeded) {
      console.log(`t3 relay: T3 did not set the thread default on project ${projectId}; it will ask again`);
      return;
    }
    applied.add(projectId);
    projectStore.save([...applied]).catch((err: unknown) => console.log(`t3 relay: could not save the projects it set: ${err instanceof Error ? err.message : String(err)}`));
  }

  /** Closes a resynced downstream socket once its pending requests are answered, or at its deadline. */
  function maybeResync(pipe: Pipe): void {
    if (!pipe.resync || (pipe.pending.size > 0 && Date.now() < pipe.deadline)) return;
    pipe.resync = false;
    if (pipe.down.readyState === WebSocket.OPEN) pipe.down.close(RESYNC_CLOSE, "resync");
  }

  function closeOffline(down: WebSocket): void {
    if (down.readyState === WebSocket.OPEN) down.close(OFFLINE_CLOSE, OFFLINE_REASON);
  }

  /** Ends a downstream socket and the upstream one held for it. */
  function drop(pipe: Pipe): void {
    pipes.delete(pipe);
    const up = pipe.up;
    pipe.up = null;
    up?.close(NORMAL_CLOSE);
  }

  /**
   * A message from T3 Code. A request for work by a person resets the idle clock and wakes a released sandbox. Anything else is forwarded
   * while the sandbox runs. While it is released, it is answered as offline instead: T3 Code makes such calls on its own, and waking for
   * them would hold the sandbox awake again at once. Its pings are answered here: a new socket wakes the sandbox, so T3 Code must not
   * take this one for dead.
   */
  async function fromDown(pipe: Pipe, data: RawData, binary: boolean): Promise<void> {
    const sent = frames(data, binary);
    const user = sent.some((frame) => isUserAction(frame));
    if (user) {
      lastUser = Date.now();
      console.log(`[debug] port ${port} user action: ${sent.filter((frame) => isUserAction(frame)).map((frame) => frame.tag ?? frame._tag).join(", ")}`); // TEMP DEBUG
    }
    if (released && !user) {
      if (pipe.down.readyState === WebSocket.OPEN) {
        for (const frame of sent) {
          if (frame._tag === "Ping") pipe.down.send(PONG);
          else if (frame._tag === "Request" && frame.id !== undefined) pipe.down.send(dieExit(frame.id, OFFLINE_REASON));
        }
      }
      return;
    }
    // Recorded before the send, so a resync waits for this request's answer.
    for (const frame of sent) {
      if (frame._tag !== "Request" || frame.id === undefined) continue;
      pipe.pending.add(String(frame.id));
      if (isOrchestrationStream(frame)) pipe.streams.set(String(frame.id), 0);
    }
    if (released) await wake();
    if (pipe.up?.readyState !== WebSocket.OPEN) throw new Error("no upstream socket");
    pipe.up.send(data, { binary });
  }

  /** A downstream socket: its messages are relayed in order, once its upstream socket is open. */
  function attach(down: WebSocket, params: URLSearchParams): void {
    const pipe: Pipe = { down, up: null, params, pending: new Set(), streams: new Map(), resync: false, deadline: 0, heard: Date.now(), queue: Promise.resolve(), defaults: new Map() };
    const run = (task: () => Promise<void>): void => {
      pipe.queue = pipe.queue.then(task).catch(() => closeOffline(down));
    };
    down.on("message", (data, binary) => run(() => fromDown(pipe, data, binary)));
    down.on("close", () => drop(pipe));
    run(async () => {
      lastUser = Date.now();
      if (released) await wake();
      await openUp(pipe);
      if (down.readyState !== WebSocket.OPEN) {
        drop(pipe);
        return;
      }
      pipes.add(pipe);
    });
  }

  /** A token or ticket the relay gave T3 Code, or the credential that pairs it. */
  function authorized(req: IncomingMessage): boolean {
    const match = /^(?:Bearer|DPoP) (\S+)$/.exec(req.headers.authorization ?? "");
    const value = match?.[1];
    const expiresAt = value === undefined ? undefined : clientTokens.get(value);
    return expiresAt !== undefined && expiresAt > Date.now();
  }

  function takeTicket(ticket: string): boolean {
    const expiresAt = tickets.get(ticket);
    tickets.delete(ticket); // one socket per ticket
    return expiresAt !== undefined && expiresAt > Date.now();
  }

  async function issueToken(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const fields = new URLSearchParams((await readBody(req)).toString());
    const form = TokenForm.safeParse(Object.fromEntries(fields));
    if (!form.success || code.spent || code.expiresAt <= Date.now() || !same(form.data.subject_token, code.value)) {
      sendJson(res, 400, { error: "invalid_grant" });
      return;
    }
    code.spent = true;
    const value = randomBytes(RANDOM_BYTES).toString("hex");
    prune(clientTokens);
    clientTokens.set(value, Date.now() + clientTokenMs);
    persist();
    // T3 0.1.16 also requires a non-empty scope; the scope T3 asked for is echoed, else the default.
    const scope = fields.get("scope")?.trim() || DEFAULT_TOKEN_SCOPE;
    sendJson(res, 200, { access_token: value, issued_token_type: ACCESS_TOKEN_TYPE, token_type: "Bearer", expires_in: settings.clientTokenSeconds, scope });
  }

  /**
   * A request T3 Code makes to the sandbox: relayed with the relay's own token. A write is a user action and wakes a released sandbox.
   * A read does neither, so T3 Code's polling does not keep the sandbox awake, and a released sandbox answers it as offline.
   */
  async function forward(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!authorized(req)) return sendJson(res, 401, { error: "unauthorized" });
    const write = req.method !== "GET";
    if (released && !write) return sendText(res, 503, OFFLINE_REASON);
    if (write) lastUser = Date.now();
    try {
      if (released) await wake();
      await authorize();
    } catch (err) {
      return sendText(res, 503, offline(err));
    }
    const target = upstream + (req.url ?? "/");
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) {
      if (value !== undefined && !REQUEST_DROP.has(name)) headers.set(name, Array.isArray(value) ? value.join(", ") : value);
    }
    for (const [name, value] of Object.entries(upstreamAuth(req.method ?? "GET", target))) headers.set(name, value);
    const body = await readBody(req);
    try {
      const up = await fetch(target, { method: req.method, headers, body: body.length > 0 ? body : undefined, signal: AbortSignal.timeout(callMs) });
      const answer: Record<string, string> = {};
      up.headers.forEach((value, name) => {
        // The relay answers CORS itself (in handle), so the sandbox's own access-control headers are not passed on.
        if (!RESPONSE_DROP.has(name) && !name.startsWith("access-control-")) answer[name] = value;
      });
      res.writeHead(up.status, answer);
      res.end(Buffer.from(await up.arrayBuffer()));
    } catch (err) {
      sendText(res, 503, offline(err));
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const { pathname } = new URL(req.url ?? "/", base);
    // T3 Code's page calls the relay from its own origin, so the browser needs these headers on every answer. Its preflight carries no
    // token, so it is answered here, before any check.
    res.setHeader("access-control-allow-origin", "*");
    res.setHeader("access-control-expose-headers", "etag");
    if (req.method === "OPTIONS") {
      res.setHeader("access-control-allow-methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
      res.setHeader("access-control-allow-headers", String(req.headers["access-control-request-headers"] ?? "*"));
      res.setHeader("access-control-max-age", "600");
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method === "GET" && pathname === Paths.environment) {
      if (descriptor === null) return sendText(res, 503, "T3 has not described itself yet");
      return sendJson(res, 200, descriptor);
    }
    if (req.method === "POST" && pathname === Paths.token) return issueToken(req, res);
    if (req.method === "GET" && pathname === Paths.session) {
      if (!authorized(req)) return sendJson(res, 401, { error: "unauthorized" });
      if (session === null) return sendText(res, 503, "T3 has not described its session yet");
      return sendJson(res, 200, { ...session, expiresAt: new Date(Date.now() + clientTokenMs).toISOString() });
    }
    // T3 0.1.16 asks for a ticket per use: /api/auth/websocket-ticket/rpc. Those are the relay's too, or the socket is refused.
    if (req.method === "POST" && (pathname === Paths.ticket || pathname.startsWith(`${Paths.ticket}/`))) {
      if (!authorized(req)) return sendJson(res, 401, { error: "unauthorized" });
      const ticket = randomBytes(RANDOM_BYTES).toString("hex");
      const expiresAt = Date.now() + ticketMs;
      prune(tickets);
      tickets.set(ticket, expiresAt);
      return sendJson(res, 200, { ticket, expiresAt: new Date(expiresAt).toISOString() });
    }
    return forward(req, res);
  }

  const server = createServer((req, res) => {
    handle(req, res).catch(() => {
      if (res.headersSent) res.end();
      else sendText(res, 500, "the relay failed");
    });
  });
  const sockets = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", base);
    if (url.pathname !== Paths.socket) return refuse(socket, 404, "Not Found");
    const ticket = url.searchParams.get("wsTicket");
    const ok = (ticket !== null && takeTicket(ticket)) || authorized(req);
    if (!ok) return refuse(socket, 401, "Unauthorized");
    sockets.handleUpgrade(req, socket, head, (down) => attach(down, url.searchParams));
  });

  // The sandbox is awake now: pair (or renew) and read what T3 Code will be shown, before the relay answers anything. A restored relay
  // does none of this: it answers from its cache, released, until T3 Code acts.
  if (!restoring) {
    await authorize();
    await refreshCache();
  }
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, LOOPBACK, () => {
      server.off("error", reject);
      resolve();
    });
  });
  if (!restoring) startTicker();

  return {
    url: base,
    code: code.value,
    sleep() {
      if (!released) release();
    },
    async close() {
      stopTicker();
      for (const pipe of [...pipes]) {
        pipe.down.close(GOING_AWAY_CLOSE, "relay closed");
        drop(pipe);
      }
      sockets.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
