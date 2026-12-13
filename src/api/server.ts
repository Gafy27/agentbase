// The session API for one local user (P20.3.5, P20.4.3). Every call is the local user, who presents the token in the config.
// Requests are parsed with zod, rows are zod-parsed by the store, and the only other input is the config.

import { randomUUID, timingSafeEqual } from "node:crypto";
import { createServer as httpServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { json } from "node:stream/consumers";
import { WebSocketServer } from "ws";
import { z } from "zod";
import type { Config } from "../config.ts";
import { parseCredentials } from "../claude/native.ts";
import { scrub } from "../credentials/credentials.ts";
import { seal } from "../credentials/vault.ts";
import { checkKey, sandboxAdapters } from "../sandbox/index.ts";
import type { Adapters } from "../ports.ts";
import { SandboxGoneError } from "../ports.ts";
import { ConnectionName, DEFAULT_CONNECTION, KeyedProvider, SandboxId, SandboxRecordSchema } from "../sandbox/record.ts";
import { envOf } from "../gateway/config.ts";
import { ConnectorRefused, UserHostStored, type Definition, type Device, type Env } from "../gateway/definition.ts";
import { guard, systemResolver, type Resolver } from "../gateway/ssrf.ts";
import { registry } from "../gateway/registry.ts";
import { ConnectionAccess, ConnectorName } from "../storage/entities.ts";
import {
  ConflictError, connectSubscription, createMachine, destroyMachine, getMachine, init, listClaudeSessions, listConnections, listMachines,
  listToolConnections, NotFoundError, putConnection, removeConnection, removeToolConnection, saveToolConnection, type Db,
} from "../storage/store.ts";
import { endClaudeSession, startClaudeSession, type SessionDeps } from "../session/interactive.ts";
import { endSession } from "../gateway/sessions.ts";
import { serveTerminal, sshAttach } from "../session/terminal.ts";
import { RepoUrl } from "../session/workspace.ts";
import { memoryBuildLock } from "../sandbox/provision.ts";

// --- Request shapes ---

const MachineCreate = z.looseObject({ name: SandboxId });
const SubscriptionAdd = z.strictObject({ provider: z.literal("anthropic"), credentials: z.string().min(1) });
// P8.1 D2: the key arrives once, in this body, and is never returned. Its shape is checked by the provider.
const ProviderAdd = z.strictObject({ provider: KeyedProvider, name: ConnectionName.default(DEFAULT_CONNECTION), key: z.string().min(1) });
// P12.1 D5, P15.1 D8: a secret connector takes its key once; an upstream connector takes its name, address and header.
const ConnectionAdd = z.looseObject({ connector: ConnectorName });
const ConnectionKey = z.strictObject({ key: z.string().min(1) });
const ProviderQuery = z.strictObject({ name: ConnectionName.default(DEFAULT_CONNECTION) });
const ClaudeSessionBody = z.strictObject({ name: SandboxId, model: z.string().min(1).optional(), repo: RepoUrl.optional(), resume: z.uuid().optional() });
const ClaudeSessionEndBody = z.strictObject({ name: SandboxId, session: z.uuid() });
const ClaudeSshBody = z.strictObject({ name: SandboxId, session: z.uuid(), publicKey: z.string().min(1) });
/** What a device flow's choice names: one option of the poll's list, some of its items, and an access the device allows. */
const FlowChoice = z.strictObject({ group: z.number().int(), items: z.array(z.number().int()).min(1), access: ConnectionAccess });
/** Subscription lifetime: a stored login stays usable this long. Its access token expires sooner; the refresh token keeps it alive. */
const SUBSCRIPTION_MS = 365 * 24 * 60 * 60 * 1000;

type Probe = typeof checkKey;
type Reply = [status: number, body: unknown];

/** A device flow in progress. Its state keeps only what the choice needs; it lives in memory until chosen or expired. */
interface Flow { connector: string; device: Device; state: unknown; access: string[]; expires: number }

/** P15.1 D4: an address the guard refuses when a connection is added. The message names the class, never the address. */
class AddressRefusedError extends Error {}
/** P8.1 D4: the provider refused the key. The message is the provider's, with the key removed from it. */
class KeyRefusedError extends Error {}

interface Ctx {
  db: Db; user: string; probe: Probe; env: Env; sendHttp: typeof fetch; resolve: Resolver; session: SessionDeps;
  flows: Map<string, Flow>; req: IncomingMessage; res: ServerResponse; url: URL; id: string; flow: string;
  /** The start command of each session this process started (src/session/terminal.ts). */
  commands: Map<string, string>; sshSeconds: number;
}

const body = <T extends z.ZodType>(c: Ctx, schema: T) => json(c.req).then((raw) => schema.parse(raw));

const routes: Record<string, (c: Ctx) => Promise<Reply | void>> = {
  "GET /machines": async (c) => [200, listMachines(c.db, c.user)],
  "GET /machines/:id": async (c) => [200, getMachine(c.db, c.user, c.id)],
  // P21: the Claude Code sessions on a machine, newest first, to pick one to resume.
  "GET /machines/:id/sessions": async (c) => [200, listClaudeSessions(c.db, c.user, getMachine(c.db, c.user, c.id).id)],
  // P5.1 D7: the record's fields are checked by SandboxRecordSchema; the body only needs its name here.
  "POST /machines": async (c) => {
    const { name, ...block } = await body(c, MachineCreate);
    const { machine, created } = createMachine(c.db, c.user, name, SandboxRecordSchema.parse(block));
    return [created ? 201 : 200, machine];
  },
  "DELETE /machines/:id": async (c) => {
    // Each session on the machine ends first: its tokens are revoked and its placeholders go (gateway/sessions.ts).
    const machine = getMachine(c.db, c.user, c.id);
    for (const session of listClaudeSessions(c.db, c.user, machine.id)) await endSession(c.db, session.id);
    destroyMachine(c.db, c.user, c.id);
    return [204, undefined];
  },

  "GET /providers": async (c) => [200, listConnections(c.db, c.user)],
  "POST /providers": async (c) => {
    const { provider, name, key } = await body(c, ProviderAdd);
    try {
      await c.probe(provider, key);
    } catch (err) {
      throw new KeyRefusedError(`the ${provider} key was refused: ${scrub(err instanceof Error ? err.message : String(err), [key])}`);
    }
    return [201, putConnection(c.db, c.user, provider, name, seal(c.session.secret, key))];
  },
  "DELETE /providers/:id": async (c) => {
    removeConnection(c.db, c.user, c.id, ProviderQuery.parse({ name: c.url.searchParams.get("name") ?? undefined }).name);
    return [204, undefined];
  },

  // The Claude Code login file the person copies into their sandboxes (src/claude/native.ts). The token is never sent back.
  "POST /subscriptions": async (c) => {
    const { provider, credentials } = await body(c, SubscriptionAdd);
    parseCredentials(credentials); // refused before anything is stored when it is not a Claude Code login
    const expiresAt = new Date(Date.now() + SUBSCRIPTION_MS);
    connectSubscription(c.db, c.user, provider, seal(c.session.secret, credentials), expiresAt);
    return [201, { provider, expires_at: expiresAt.toISOString() }];
  },

  // P18.2 D8: starts an interactive Claude Code session on a machine, and returns the command the CLI runs there.
  "POST /claude-session": async (c) => {
    const { name, ...options } = await body(c, ClaudeSessionBody);
    const start = await startClaudeSession(c.db, c.session, c.user, name, options);
    c.commands.set(start.session, start.command);
    return [201, start];
  },
  // The ssh attach category (src/session/terminal.ts): the CLI sends its own public key, and gets credentials for it.
  "POST /claude-session/ssh": async (c) => {
    const { name, session, publicKey } = await body(c, ClaudeSshBody);
    return [201, await sshAttach(c.db, c.session, c.user, name, session, publicKey, c.sshSeconds, c.commands)];
  },
  // The session has ended: the login Claude Code may have refreshed in the sandbox is read back and stored.
  "POST /claude-session/end": async (c) => {
    const { name, session } = await body(c, ClaudeSessionEndBody);
    await endClaudeSession(c.db, c.session, c.user, name, session);
    return [204, undefined];
  },

  "GET /connections": async (c) => [200, listToolConnections(c.db, c.user)],
  "GET /connectors": async () => [200, registry.filter((d) => d.connect !== "none").map((d) => ({ name: d.name, connect: d.connect, fields: d.fields }))],
  "POST /connections": async (c) => {
    const { connector, ...fields } = await body(c, ConnectionAdd);
    const def = registry.find((d) => d.name === connector && (d.connect === "secret" || d.connect === "upstream"));
    if (!def) throw new NotFoundError(`no connector named ${connector} takes a key or an address`);
    if (def.connect === "upstream") return addUpstream(c, def, fields);
    const { key } = ConnectionKey.parse(fields);
    const id = saveToolConnection(c.db, c.user, { connector, account: "", sealed: seal(c.session.secret, key) });
    return [201, { id, connector }];
  },
  "DELETE /connections/:id": async (c) => {
    removeToolConnection(c.db, c.user, c.id);
    return [204, undefined];
  },
  // A device connector (GitHub): starts a flow the person authorizes, then posts the choice of what the connection covers to the same flow.
  "POST /connect/:id": async (c) => startFlow(c, c.id),
  "POST /connect/:id/:flow": async (c) => {
    const raw = await json(c.req).catch(() => undefined);
    const flow = flowOf(c, c.id, c.flow);
    if (raw === undefined) return [200, await pollFlow(c, flow)];
    return finishFlow(c, c.flow, flow, FlowChoice.parse(raw));
  },
};

/** P15.1 D1, D4, D8: an upstream connection is checked by the guard at add time, sealed as one blob, and returned with its host. */
async function addUpstream(c: Ctx, def: Definition, fields: Record<string, unknown>): Promise<Reply> {
  const made = def.hooks(envOf(def, c.env)).store!(def.input!.parse(fields));
  const stored = UserHostStored.parse(made.stored);
  const verdict = await guard.pin(new URL(stored.url).hostname, c.resolve);
  if (!verdict.ok) {
    const why = { name: "it names a host that is refused", address: "it resolves to a private, loopback, link-local or metadata address", unresolved: "it does not resolve" }[verdict.reason];
    throw new AddressRefusedError(`the address is not allowed: ${why}`);
  }
  const host = String(made.details.host);
  const id = saveToolConnection(c.db, c.user, { connector: def.name, account: made.account, sealed: seal(c.session.secret, JSON.stringify(stored)), details: made.details });
  return [201, { id, connector: def.name, account: made.account, host }];
}

/** A device connector is served only when this service has its App: otherwise its flow is not offered. */
function deviceOf(c: Ctx, name: string): Device {
  const def = registry.find((d) => d.name === name && d.connect === "device");
  const device = def?.hooks(envOf(def, c.env)).device;
  if (!device) throw new ConflictError(`${name} is not enabled on this service`);
  return device;
}

/** A device flow another connector started, or one that expired, is not found. */
function flowOf(c: Ctx, connector: string, id: string): Flow {
  const flow = c.flows.get(id);
  if (!flow || flow.connector !== connector || flow.expires < Date.now()) {
    c.flows.delete(id);
    throw new NotFoundError(`no ${connector} connection is in progress with that id: run agentbase connect ${connector} again`);
  }
  return flow;
}

/** Starts a device flow for a connector: the person is shown a code, and the flow waits in memory until it is chosen or expires. */
async function startFlow(c: Ctx, connector: string): Promise<Reply> {
  const device = deviceOf(c, connector);
  const started = await device.start(c.sendHttp);
  const id = randomUUID();
  c.flows.set(id, { connector, device, state: started.state, access: [], expires: Date.now() + started.lifetime_ms });
  return [201, { id, ...started.public }];
}

/** One poll asks the service once. `pending` until the person has authorized; then the options they may choose from are listed. */
async function pollFlow(c: Ctx, flow: Flow): Promise<{ status: "pending" } | { status: "ready"; note: string | null; access: string[]; options: unknown[] }> {
  const answer = await flow.device.poll(flow.state, c.sendHttp);
  if (!answer.ready) return { status: "pending" };
  flow.state = answer.state;
  flow.access = answer.access;
  return { status: "ready", note: answer.note, access: answer.access, options: answer.options };
}

/** The person's choice saves the connection with what the connector says it covers. The flow is spent once it is saved. */
async function finishFlow(c: Ctx, id: string, flow: Flow, choice: z.infer<typeof FlowChoice>): Promise<Reply> {
  if (!flow.access.includes(choice.access)) throw new ConflictError(`access is one of ${flow.access.join(", ")}`);
  const saved = await flow.device.finish(flow.state, choice);
  const connection = saveToolConnection(c.db, c.user, {
    connector: flow.connector, account: saved.account, details: saved.details, access: ConnectionAccess.parse(saved.access),
  });
  c.flows.delete(id);
  return [201, { id: connection, connector: flow.connector, account: saved.account, access: saved.access }];
}

const send = (res: ServerResponse, status: number, payload: unknown) =>
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(payload));

function statusOf(err: unknown): number {
  if (err instanceof z.ZodError || err instanceof SyntaxError) return 400;
  if (err instanceof NotFoundError) return 404;
  if (err instanceof ConflictError) return 409;
  if (err instanceof KeyRefusedError) return 422;
  if (err instanceof SandboxGoneError) return 410;
  if (err instanceof AddressRefusedError) return 400;
  if (err instanceof ConnectorRefused) return err.status;
  return 500;
}

/**
 * Matches a request to a route. A `:name` segment takes any value; the first one is the id and the second is the flow. A literal
 * segment must be equal. Returns the route's key and its values, or null when none matches.
 */
function matchRoute(method: string, pathname: string): { handler: (typeof routes)[string]; id: string; flow: string } | null {
  const parts = pathname.split("/");
  for (const [pattern, handler] of Object.entries(routes)) {
    const [verb, path] = [pattern.slice(0, pattern.indexOf(" ")), pattern.slice(pattern.indexOf(" ") + 1)];
    const want = path.split("/");
    if (verb !== method || want.length !== parts.length) continue;
    const params: string[] = [];
    const matched = want.every((segment, i) => {
      if (segment.startsWith(":")) return params.push(parts[i]!) > 0;
      return segment === parts[i];
    });
    if (matched) return { handler, id: decodeURIComponent(params[0] ?? ""), flow: decodeURIComponent(params[1] ?? "") };
  }
  return null;
}

/** The config's token must be presented as the bearer. Without one in the config (before `init`), nothing is let in. */
const tokenMatches = (given: string, token: string | undefined): boolean => {
  if (!token) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
};

export function createServer(db: Db, { config, secret, probe = checkKey, fetch: sendHttp = fetch, resolve = systemResolver, sandbox = sandboxAdapters(config) }:
  { config: Config; secret: Buffer; probe?: Probe; fetch?: typeof fetch; resolve?: Resolver; sandbox?: Adapters["sandbox"] }): Server {
  const user = init(db);
  const session: SessionDeps = {
    secret, tools: { env: config.connectors }, sandbox, models: config.models, buildLock: memoryBuildLock(),
  };
  const flows = new Map<string, Flow>();
  const commands = new Map<string, string>();
  const terminals = new WebSocketServer({ noServer: true });
  const server = httpServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (!tokenMatches(req.headers.authorization?.replace(/^Bearer /, "") ?? "", config.token)) return void res.writeHead(401).end();

      const matched = matchRoute(req.method ?? "", url.pathname);
      if (!matched) return void send(res, 404, { error: "not found" });

      const reply = await matched.handler({
        db, user, probe, env: config.connectors, sendHttp, resolve, session, flows, req, res, url, id: matched.id, flow: matched.flow,
        commands, sshSeconds: config.timeouts.sshCertificateSeconds,
      });
      if (reply) send(res, ...reply);
    } catch (err) {
      if (res.headersSent) return void res.end();
      const status = statusOf(err);
      if (status === 500) console.error(err);
      send(res, status, err instanceof z.ZodError ? { error: "invalid request", issues: err.issues }
        : { error: status === 500 ? "internal error" : (err as Error).message });
    }
  });
  // The websocket terminal (src/session/terminal.ts). The token is checked before the upgrade, so a refused client gets a 401 and nothing else.
  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname !== "/claude-session/terminal") return void socket.destroy();
    if (!tokenMatches(req.headers.authorization?.replace(/^Bearer /, "") ?? "", config.token)) {
      return void socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
    }
    terminals.handleUpgrade(req, socket, head, (ws) => void serveTerminal(ws, db, session, user, Object.fromEntries(url.searchParams), commands));
  });
  return server;
}
