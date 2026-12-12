// Session API (P1.3), with the org, member, invite, key and audit routes of P9.1. Requests are parsed with zod, responses are
// zod-parsed rows, and every call acts as the person its token or key names, in the org it names (P9.1 L1).

import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createServer as httpServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { json } from "node:stream/consumers";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { ConnectionName, DEFAULT_CONNECTION, KeyedProvider, PROVIDERS, SandboxId, SandboxRecordSchema } from "../sandbox/record.ts";
import type { GoogleConfig } from "../auth/google.ts";
import { authRoutes } from "../auth/routes.ts";
import { AuthError } from "../auth/auth.ts";
import { ModelProvider, scrub } from "../credentials/credentials.ts";
import { seal } from "../credentials/vault.ts";
import { checkKey } from "../sandbox/index.ts";
import { DEVICE_ROUTES, type DeviceRoute } from "./device.ts";
import { addDevice, deviceByToken } from "../storage/devices.ts";
import { envOf } from "../gateway/config.ts";
import { ConnectorRefused, UserHostStored, type Definition, type Device, type Env, type Option } from "../gateway/definition.ts";
import { guard, systemResolver, type Resolver } from "../gateway/ssrf.ts";
import { registry } from "../gateway/registry.ts";
import { BotView, ClaudeToken, ConnectionAccess, ConnectorName, DEFAULT_KEY_DAYS, Email, KeyDays, KeyView, MemberView, Message, ModelView, Org, ProviderConnection, Role, Session, SessionsQuery, InviteView, AuditView, ModelKeyView, NoteView, newSecret } from "../storage/entities.ts";
import { BotCreate, BotName, BotSpec, editBot, makeBot } from "../session/bots.ts";
import { EpochConfig, requestRotation } from "../memory/epochs.ts";
import { changeNote, listNotes, MemoryConfig, undoNote, type Scope } from "../memory/memory.ts";
import { changeModel, startSession } from "../session/start.ts";
import { endClaudeSession, renewClaudeSession, startClaudeSession, type InteractiveConfig } from "../session/interactive.ts";
import { SandboxRequest } from "../session/resolve.ts";
import {
  addMember, audit, changeRole, connectionKey, connectSubscription, ConflictError, createInvite, createKey, createOrgFor, createSandbox, deleteSandbox,
  defaultProvider, ForbiddenError, getSandbox, getSession, InviteDays, listAudit, listBots, listConnections, listEvents, listInvites, listKeys, listMembers,
  listModelKeys, listModels, listOrgs, listSandboxes, listSessions, listToolConnections, NotFoundError, principal, putConnection, putModelKey,
  redeemInvite, removeConnection, removeMember, removeModelKey, removeToolConnection, revokeInvite, revokeKey, saveToolConnection, sendMessage,
  setDefaultProvider, stopSession, switchOrg, toolConnectionOwner, type Db, type Who,
} from "../storage/store.ts";

// --- Request and response shapes ---

const Send = z.strictObject({ message: z.string(), idempotency_key: z.string().min(1).max(255).optional() });
// P14.1 D9, P17.1 D4: a bot, a sandbox and a model are all optional; each default is resolved when the session is made.
const Create = Send.extend({ bot: z.string().min(1).optional(), sandbox: SandboxRequest.optional(), model: z.string().min(1).optional() });
const SessionModel = z.strictObject({ model: z.string().min(1) });
const DefaultProvider = z.strictObject({ provider: z.enum(PROVIDERS).nullable() });
const SessionView = Session.pick({ id: true, bot_id: true, model: true, status: true, created_at: true });
const MessageView = Message.pick({ id: true, session_id: true, text: true, state: true });
const LastEventId = z.string().regex(/^\d+$/).transform(Number).default(0);
const Id = z.uuid();
// P3.3 Q14: a claude setup-token is one-year (B-18), so the expected expiry is a year from now until the real one is read.
const Subscribe = z.strictObject({ provider: z.literal("anthropic"), token: ClaudeToken });
const SUBSCRIPTION_MS = 365 * 24 * 60 * 60 * 1000;
// P5.1 D7: the record's fields are checked by SandboxRecordSchema, so the body only needs its id here.
const SandboxCreate = z.looseObject({ id: SandboxId });
// P8.1 D2: the key arrives once, in this body, and is never returned. Its shape is checked by the provider (D4).
// P16.1 D2: a device takes no key; its token is made by the server and returned once.
const ProviderAdd = z.union([
  z.strictObject({ provider: z.literal("device"), name: ConnectionName.default(DEFAULT_CONNECTION) }),
  z.strictObject({ provider: KeyedProvider, name: ConnectionName.default(DEFAULT_CONNECTION), key: z.string().min(1) }),
]);
// P9.1 D3: the org's own model key, sent once and sealed. It is not checked against the provider.
const ModelKeyAdd = z.strictObject({ provider: ModelProvider, key: z.string().min(1) });
const OrgCreate = z.strictObject({ name: z.string().trim().min(1).max(100) });
const RoleChange = z.strictObject({ role: Role });
const InviteCreate = z.strictObject({
  role: Role, note: z.string().trim().max(200).nullable().default(null), expires_in_days: InviteDays.default(7),
});
const MemberAdd = z.strictObject({ email: Email, role: Role.default("member"), expires_in_days: InviteDays.default(7) });
const Redeem = z.strictObject({ code: z.string().min(1) });
const KeyCreate = z.strictObject({ expires_in_days: KeyDays.default(DEFAULT_KEY_DAYS) });
// P12.1 D5, D9, D12, P15.2 D10: a connector's key arrives once, sealed and never returned. A device connector starts a flow the person
// authorizes; the choice of what it covers is posted to the same flow, and the answer is saved as a connection.
const Scope = z.enum(["personal", "org"]);
const ToolAdd = z.looseObject({ connector: ConnectorName, scope: Scope.default("personal") });
const ToolKeyAdd = z.strictObject({ key: z.string().min(1) });
const ConnectorSlug = z.string().regex(/^[a-z][a-z0-9-]{0,30}$/);
/** What a flow's choice names: one option of the poll's list, some of its items, and an access the device allows. */
const FlowChoice = z.strictObject({ group: z.number().int(), items: z.array(z.number().int()).min(1), access: ConnectionAccess });
const Me = z.object({ org: z.uuid(), user: z.uuid().nullable(), role: Role.nullable(), via: z.enum(["token", "key"]) });
/** A device flow in progress. The person's user token lives only inside a poll; the state keeps only what the choice needs. */
interface Flow { org: string; user: string; owner: string | null; connector: string; device: Device; state: unknown; access: string[]; expires: number }

/** Ids in the path, by collection. A sandbox's is its name; a provider's is the provider itself; a model key's is its provider. */
const IdOf: Record<string, z.ZodType<string>> = { sandboxes: SandboxId, bots: BotName, providers: z.enum(PROVIDERS), "model-keys": ModelProvider, connect: ConnectorSlug };

// --- Routes ---

/** `secret` seals stored keys and tokens. `who` is the caller: its person, its role and whether a token or a key was used. */
type Probe = typeof checkKey;
interface Ctx {
  db: Db; who: Who; secret: Buffer; probe: Probe; id: string; url: URL; req: IncomingMessage; res: ServerResponse; pollMs: number;
  env: Env; flows: Map<string, Flow>; sendHttp: typeof fetch; flow: string; resolve: Resolver; context: EpochConfig;
  /** P18.2: the launch settings for interactive sessions. Null when no model proxy is configured. */
  launch: InteractiveConfig | null;
}

/** P15.1 D4: an address the guard refuses when a connection is added. The message names the class, never the address. */
class AddressRefusedError extends Error {}

/** P8.1 D4: the provider refused the key. The message is the provider's, with the key removed from it. */
class KeyRefusedError extends Error {}
type Reply = [status: number, body: unknown];

const body = <T extends z.ZodType>(c: Ctx, schema: T) => json(c.req).then((raw) => schema.parse(raw));

/** The statuses a session never leaves (P1.3 D3). */
const ENDED = ["stopped", "failed"];
const MANAGERS: Role[] = ["owner", "admin"];

/** P18.2: interactive sessions need the model proxy, which the planner gives the sandbox the address of. */
const launchOf = (c: Ctx): InteractiveConfig => {
  if (!c.launch) throw new ConflictError("interactive sessions are not set up on this service: AGENTBASE_MODEL_PROXY_URL is unset");
  return c.launch;
};

/** P9.1 D2: the owner and the admin run the org's people, providers and keys. */
const manager = (who: Who) => who.role !== null && MANAGERS.includes(who.role);
/** P9.1 D2, D4: a key never manages members, keys or providers. Only a person does. Returns the person. */
/** P17.2: the person's own notes, across their bots. The API is not a turn, so nothing in it is outside content. */
const memoryScope = (c: Ctx): Scope => ({ org: c.who.org, user: personOf(c), bot: null, message: null, outside: false });
const NoteText = z.strictObject({ text: z.string().trim().min(1) });

function personOf(c: Ctx): string {
  if (c.who.via !== "token" || !c.who.user) throw new ForbiddenError("an API key cannot do this: sign in as a person");
  return c.who.user;
}
function needManager(c: Ctx): void {
  if (!manager(c.who)) throw new ForbiddenError("this needs the owner or admin role");
}

/** P9.1 D5: a session's content belongs to the person who started it. A session with no person is the org's. */
const ownsSession = (s: Session, who: Who) => s.user_id === null || s.user_id === who.user;
/** Status and stop: the person who started the session, or an owner or admin. Anyone else gets not found, not a refusal. */
const seesSession = (s: Session, who: Who) => ownsSession(s, who) || manager(who);

/** D2: stored events after the client's last id, then new ones. The rows are the truth; the wait only sets how soon they show. */
async function stream({ db, who, id, req, res, pollMs }: Ctx): Promise<void> {
  let after = LastEventId.parse(req.headers["last-event-id"]);
  const session = await getSession(db, who.org, id); // a missing or foreign session is refused before the stream opens
  if (!ownsSession(session, who)) throw new NotFoundError("not found");
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  while (!res.closed) {
    let events = await listEvents(db, who.org, id, after);
    if (!events.length) {
      // Nothing new: read the status after the empty list. If the session has ended, read the list once more, after the
      // status, so no event stored before the end is left out (L2). A running session just waits.
      if (!ENDED.includes((await getSession(db, who.org, id)).status)) {
        res.write(": keepalive\n\n");
        await sleep(pollMs);
        continue;
      }
      events = await listEvents(db, who.org, id, after);
      if (!events.length) break;
    }
    for (const e of events) {
      res.write(`id: ${e.seq}\nevent: ${e.kind}\ndata: ${JSON.stringify(e)}\n\n`);
      after = e.seq;
    }
  }
  res.end();
}

/** D4, L8: a personal connection is its owner's; an org connection is changed by an owner or an admin. Returns the owner, or null for the org. */
function ownerFor(c: Ctx, scope: z.infer<typeof Scope>): string | null {
  const user = personOf(c);
  if (scope === "org") needManager(c);
  return scope === "org" ? null : user;
}

/** A device connector is served only when this service has its App (D7): otherwise its flow is not offered. */
function deviceOf(c: Ctx, name: string): Device {
  const def = registry.find((d) => d.name === name && d.connect === "device");
  const device = def?.hooks(envOf(def, c.env)).device;
  if (!device) throw new ConflictError(`${name} is not enabled on this service`);
  return device;
}

/** A device flow the caller started. Another person's, another org's, another connector's, or an expired one is not found. */
function flowOf(c: Ctx, connector: string, id: string): Flow {
  const flow = c.flows.get(id);
  if (!flow || flow.org !== c.who.org || flow.user !== c.who.user || flow.connector !== connector || flow.expires < Date.now()) {
    c.flows.delete(id);
    throw new NotFoundError(`no ${connector} connection is in progress with that id: run agentbase connect ${connector} again`);
  }
  return flow;
}

/** Starts a device flow for a connector: the person is shown a code, and the flow waits in memory until it is chosen or expires. */
async function startFlow(c: Ctx, connector: string): Promise<Reply> {
  const device = deviceOf(c, connector);
  const { scope } = await body(c, z.strictObject({ scope: Scope.default("personal") }));
  const user = personOf(c);
  const owner = ownerFor(c, scope);
  const started = await device.start(c.sendHttp);
  const id = randomUUID();
  c.flows.set(id, { org: c.who.org, user, owner, connector, device, state: started.state, access: [], expires: Date.now() + started.lifetime_ms });
  return [201, { id, ...started.public }];
}

/** One poll asks the service once. `pending` until the person has authorized; then the options they may choose from are listed. */
async function pollFlow(c: Ctx, flow: Flow): Promise<{ status: "pending" } | { status: "ready"; note: string | null; access: string[]; options: Option[] }> {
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
  const connection = await saveToolConnection(c.db, c.who.org, flow.owner, {
    connector: flow.connector, account: saved.account, details: saved.details, access: ConnectionAccess.parse(saved.access),
  });
  c.flows.delete(id);
  const scope = flow.owner ? "personal" : "org";
  await audit(c.db, c.who.org, c.who.user, "connection.add", flow.connector, { scope, account: saved.account, access: saved.access, id: connection });
  return [201, { id: connection, connector: flow.connector, scope, account: saved.account, access: saved.access }];
}

/** P15.1 D1, D4, D8: an upstream connection is checked by the guard at add time, sealed as one blob, and audited with its name, scope and host. */
async function addUpstream(c: Ctx, def: Definition, owner: string | null, scope: z.infer<typeof Scope>, fields: Record<string, unknown>): Promise<Reply> {
  const made = def.hooks(envOf(def, c.env)).store!(def.input!.parse(fields));
  const stored = UserHostStored.parse(made.stored);
  const verdict = await guard.pin(new URL(stored.url).hostname, c.resolve);
  if (!verdict.ok) {
    const why = { name: "it names a host that is refused", address: "it resolves to a private, loopback, link-local or metadata address", unresolved: "it does not resolve" }[verdict.reason];
    throw new AddressRefusedError(`the address is not allowed: ${why}`);
  }
  const host = String(made.details.host);
  const id = await saveToolConnection(c.db, c.who.org, owner, {
    connector: def.name, account: made.account, sealed: seal(c.secret, JSON.stringify(stored)), details: made.details,
  });
  await audit(c.db, c.who.org, c.who.user, "connection.add", def.name, { scope, account: made.account, host });
  return [201, { id, connector: def.name, scope, account: made.account, host }];
}

const routes: Record<string, (c: Ctx) => Promise<Reply | void>> = {
  "GET /me": async (c) => [200, Me.parse(c.who)],

  // P17.1 D1, D3: a bot is its maker's. Its harness and model are checked by the service (D5).
  "POST /bots": async (c) => {
    const bot = await makeBot(c.db, c.who.org, personOf(c), await body(c, BotCreate));
    return [201, BotView.parse(bot)];
  },
  "GET /bots": async (c) => [200, z.array(BotView).parse(await listBots(c.db, c.who.org, personOf(c)))],
  "PATCH /bots/:id": async (c) => [200, BotView.parse(await editBot(c.db, c.who.org, personOf(c), c.id, await body(c, BotSpec), c.context))],

  // P17.2 G4: the person reads, edits, forgets and undoes their notes. An edit supersedes the note, and an undo reverses the last change.
  "GET /memory": async (c) => [200, z.array(NoteView).parse(await listNotes(c.db, c.who.org, personOf(c)))],
  "PATCH /memory/:id": async (c) => [200, { message: await changeNote(c.db, memoryScope(c), { action: "supersede", id: c.id, text: (await body(c, NoteText)).text }) }],
  "DELETE /memory/:id": async (c) => [200, { message: await changeNote(c.db, memoryScope(c), { action: "forget", id: c.id }) }],
  "POST /memory/:id/undo": async (c) => {
    await undoNote(c.db, c.who.org, personOf(c), c.id);
    return [200, { ok: true }];
  },

  "POST /sessions": async (c) => {
    const { message, idempotency_key, ...rest } = await body(c, Create);
    return [201, SessionView.parse(await startSession(c.db, c.who.org, { text: message, key: idempotency_key, user: c.who.user, queueCap: c.context.AGENTBASE_QUEUE_CAP, ...rest }))];
  },
  "GET /models": async (c) => [200, z.array(ModelView).parse(await listModels(c.db))],
  // P13.1 D5: the sessions the caller may see. `mine=true` narrows it to the caller's own, for `chat -c`.
  "GET /sessions": async (c) => {
    const { limit, mine } = SessionsQuery.parse(Object.fromEntries(c.url.searchParams));
    return [200, await listSessions(c.db, { org: c.who.org, user: c.who.user, all: manager(c.who), mine, limit })];
  },
  "GET /sessions/:id": async (c) => {
    const session = await getSession(c.db, c.who.org, c.id);
    if (!seesSession(session, c.who)) throw new NotFoundError("not found");
    return [200, SessionView.parse(session)];
  },
  // P14.1 D11: any member may change a session's model, and the next message runs on it.
  "PATCH /sessions/:id": async (c) => {
    const user = c.who.user;
    if (user === null || c.who.role === null) throw new ForbiddenError("only a member of the org may change a session's model");
    const { model } = await body(c, SessionModel);
    return [200, SessionView.parse(await changeModel(c.db, c.who.org, c.id, model, user))];
  },
  "POST /sessions/:id/messages": async (c) => {
    const session = await getSession(c.db, c.who.org, c.id);
    if (!ownsSession(session, c.who)) throw new NotFoundError("not found");
    const { message, idempotency_key } = await body(c, Send);
    return [202, MessageView.parse(await sendMessage(c.db, c.who.org, c.id, message, idempotency_key, c.who.user, c.context.AGENTBASE_QUEUE_CAP))];
  },
  // P17.3 D2: the person's /reset. It clears the context window and keeps the session: an idle one starts its next epoch now, a running one after its turn.
  "POST /sessions/:id/rotate": async (c) => {
    if (!ownsSession(await getSession(c.db, c.who.org, c.id), c.who)) throw new NotFoundError("not found");
    await requestRotation(c.db, c.context, c.id);
    return [200, SessionView.parse(await getSession(c.db, c.who.org, c.id))];
  },
  "POST /sessions/:id/stop": async (c) => {
    if (!seesSession(await getSession(c.db, c.who.org, c.id), c.who)) throw new NotFoundError("not found");
    return [200, SessionView.parse(await stopSession(c.db, c.who.org, c.id))];
  },
  "GET /sessions/:id/events": stream,

  "POST /sandboxes": async (c) => {
    const { id, ...block } = await body(c, SandboxCreate);
    const { sandbox, created } = await createSandbox(c.db, c.who.org, id, SandboxRecordSchema.parse(block));
    return [created ? 201 : 200, sandbox];
  },
  "GET /sandboxes": async (c) => [200, await listSandboxes(c.db, c.who.org)],
  "GET /sandboxes/:id": async (c) => [200, await getSandbox(c.db, c.who.org, c.id)],
  "DELETE /sandboxes/:id": async (c) => {
    await deleteSandbox(c.db, c.who.org, c.id);
    return [204, undefined];
  },

  // P18.2 D1, D4: an interactive Claude Code session on a named sandbox. The CLI runs the returned command, renews the lease and ends it.
  "POST /sandboxes/:id/claude-session": async (c) => {
    const user = personOf(c); // a token resolves only for an active member (principal), so the member check is the sign-in's
    const { model } = await body(c, z.strictObject({ model: z.string().min(1).optional() }));
    return [201, await startClaudeSession(c.db, launchOf(c), c.who.org, user, c.id, model)];
  },
  "POST /claude-session/:id/renew": async (c) => {
    await renewClaudeSession(c.db, launchOf(c), c.id, personOf(c));
    return [204, undefined];
  },
  "POST /claude-session/:id/end": async (c) => {
    await endClaudeSession(c.db, c.id, personOf(c));
    return [204, undefined];
  },

  "POST /subscriptions": async (c) => {
    const user = personOf(c);
    const { provider, token } = await body(c, Subscribe);
    const expiresAt = new Date(Date.now() + SUBSCRIPTION_MS);
    await connectSubscription(c.db, user, provider, seal(c.secret, token), expiresAt);
    await audit(c.db, c.who.org, user, "subscription.connect", provider);
    return [201, { provider, expires_at: expiresAt.toISOString() }]; // the token is never sent back
  },

  // P14.1 D3: the org's default provider, set by an owner or admin.
  "GET /default-provider": async (c) => [200, { provider: await defaultProvider(c.db, c.who.org) }],
  "PUT /default-provider": async (c) => {
    const user = personOf(c);
    needManager(c);
    const { provider } = await body(c, DefaultProvider);
    await setDefaultProvider(c.db, c.who.org, user, provider);
    return [204, undefined];
  },

  "GET /providers": async (c) => [200, await listConnections(c.db, c.who.org)],
  "POST /providers": async (c) => {
    const user = personOf(c);
    needManager(c);
    const add = await body(c, ProviderAdd);
    if (add.provider === "device") {
      const { name } = add;
      if (await connectionKey(c.db, c.who.org, "device", name)) throw new ConflictError(`a device named ${name} exists: remove it to get a new token`);
      const token = newSecret();
      const id = await addDevice(c.db, c.who.org, name, token);
      const saved = await putConnection(c.db, c.who.org, "device", name, seal(c.secret, id));
      await audit(c.db, c.who.org, user, "provider.add", "device", { name });
      return [201, { ...ProviderConnection.parse(saved), token }];
    }
    const { provider, name, key } = add;
    try {
      await c.probe(provider, key);
    } catch (err) {
      throw new KeyRefusedError(`the ${provider} key was refused: ${scrub(err instanceof Error ? err.message : String(err), [key])}`);
    }
    const saved = await putConnection(c.db, c.who.org, provider, name, seal(c.secret, key));
    await audit(c.db, c.who.org, user, "provider.add", provider, { name });
    return [201, ProviderConnection.parse(saved)];
  },
  "DELETE /providers/:id": async (c) => {
    const user = personOf(c);
    needManager(c);
    const name = ConnectionName.parse(c.url.searchParams.get("name") ?? DEFAULT_CONNECTION);
    await removeConnection(c.db, c.who.org, c.id, name);
    await audit(c.db, c.who.org, user, "provider.remove", c.id, { name });
    return [204, undefined];
  },

  "GET /connections": async (c) => [200, await listToolConnections(c.db, c.who.org, c.who.user)],
  "GET /connectors": async () => [200, registry.filter((d) => d.connect !== "none").map((d) => ({ name: d.name, connect: d.connect, fields: d.fields }))],
  // P12.1 D5, P15.1 D8: a secret connector takes its key once; an upstream connector takes its name, address and header, and the address
  // is checked by the guard before anything is sealed.
  "POST /connections": async (c) => {
    const { connector, scope, ...fields } = await body(c, ToolAdd);
    const def = registry.find((d) => d.name === connector && (d.connect === "secret" || d.connect === "upstream"));
    if (!def) throw new NotFoundError(`no connector named ${connector} takes a key or an address`);
    const owner = ownerFor(c, scope);
    if (def.connect === "upstream") return addUpstream(c, def, owner, scope, fields);
    const { key } = ToolKeyAdd.parse(fields);
    const id = await saveToolConnection(c.db, c.who.org, owner, { connector, account: "", sealed: seal(c.secret, key) });
    await audit(c.db, c.who.org, c.who.user, "connection.add", connector, { scope, id });
    return [201, { id, connector, scope }];
  },
  "DELETE /connections/:id": async (c) => {
    const user = personOf(c);
    const owner = await toolConnectionOwner(c.db, c.who.org, c.id);
    if (owner.user_id === null) needManager(c);
    else if (owner.user_id !== user) throw new NotFoundError("not found");
    await removeToolConnection(c.db, c.who.org, c.id);
    await audit(c.db, c.who.org, user, "connection.remove", owner.connector, { scope: owner.user_id === null ? "org" : "personal" });
    return [204, undefined];
  },

  // A device flow: start shows the code; a poll asks the service once and says whether the person may choose yet; the choice posted to
  // the same flow saves the connection (P15.2 D10).
  "POST /connect/:id": async (c) => startFlow(c, c.id),
  "POST /connect/:id/:flow": async (c) => {
    const raw = await json(c.req).catch(() => undefined);
    const flow = flowOf(c, c.id, c.flow);
    if (raw === undefined) return [200, await pollFlow(c, flow)];
    return finishFlow(c, c.flow, flow, FlowChoice.parse(raw));
  },
  // The GitHub-named paths of P12.1, kept for one release, since an installed CLI may still call them (P15.2 Q-A).
  "POST /github-connects": async (c) => startFlow(c, "github"),
  "POST /github-connects/:id": async (c) => {
    const answer = await pollFlow(c, flowOf(c, "github", c.id));
    return [200, answer.status === "pending" ? answer : { status: "ready", install_url: answer.note ?? "", installations: answer.options.map((o) => ({ id: o.id, account: o.name, repositories: o.items.map((r) => ({ id: r.id, full_name: r.name })) })) }];
  },
  "POST /github-connects/:id/install": async (c) => {
    const { installation, repositories, access } = await body(c, z.strictObject({ installation: z.number().int(), repositories: z.array(z.number().int()).min(1), access: ConnectionAccess.default("read") }));
    return finishFlow(c, c.id, flowOf(c, "github", c.id), { group: installation, items: repositories, access });
  },

  "GET /model-keys": async (c) => [200, z.array(ModelKeyView).parse(await listModelKeys(c.db, c.who.org))],
  "POST /model-keys": async (c) => {
    const user = personOf(c);
    needManager(c);
    const { provider, key } = await body(c, ModelKeyAdd);
    return [201, await putModelKey(c.db, c.who.org, provider, seal(c.secret, key), user)];
  },
  "DELETE /model-keys/:id": async (c) => {
    const user = personOf(c);
    needManager(c);
    await removeModelKey(c.db, c.who.org, ModelProvider.parse(c.id), user);
    return [204, undefined];
  },

  "GET /orgs": async (c) => [200, await listOrgs(c.db, personOf(c))],
  "POST /orgs": async (c) => {
    const { name } = await body(c, OrgCreate);
    return [201, Org.parse(await createOrgFor(c.db, personOf(c), name))];
  },
  "POST /orgs/:id/switch": async (c) => {
    const user = personOf(c);
    if (!c.who.tokenId) throw new ForbiddenError("an API key belongs to one org");
    await switchOrg(c.db, c.who.tokenId, user, c.id);
    return [204, undefined];
  },

  "GET /members": async (c) => [200, z.array(MemberView).parse(await listMembers(c.db, c.who.org))],
  "POST /members": async (c) => {
    personOf(c);
    needManager(c);
    const { email, role, expires_in_days } = await body(c, MemberAdd);
    return [201, await addMember(c.db, c.who.org, c.who, email, role, expires_in_days)];
  },
  "PATCH /members/:id": async (c) => {
    personOf(c);
    const { role } = await body(c, RoleChange);
    await changeRole(c.db, c.who.org, c.who, c.id, role);
    return [204, undefined];
  },
  "DELETE /members/:id": async (c) => {
    personOf(c);
    await removeMember(c.db, c.who.org, c.who, c.id);
    return [204, undefined];
  },

  "GET /invites": async (c) => {
    personOf(c);
    needManager(c);
    return [200, z.array(InviteView).parse(await listInvites(c.db, c.who.org))];
  },
  "POST /invites": async (c) => {
    personOf(c);
    needManager(c);
    const { role, note, expires_in_days } = await body(c, InviteCreate);
    return [201, await createInvite(c.db, c.who.org, c.who, role, note, expires_in_days)];
  },
  "DELETE /invites/:id": async (c) => {
    personOf(c);
    needManager(c);
    await revokeInvite(c.db, c.who.org, c.id, c.who);
    return [204, undefined];
  },
  "POST /invites/redeem": async (c) => {
    const user = personOf(c);
    const { code } = await body(c, Redeem);
    return [200, await redeemInvite(c.db, user, code)];
  },

  "GET /keys": async (c) => [200, z.array(KeyView).parse(await listKeys(c.db, c.who.org, personOf(c)))],
  "POST /keys": async (c) => {
    const user = personOf(c);
    const { expires_in_days } = await body(c, KeyCreate);
    return [201, await createKey(c.db, c.who.org, user, expires_in_days)]; // the key is shown once, here
  },
  "DELETE /keys/:id": async (c) => {
    personOf(c);
    await revokeKey(c.db, c.who.org, c.id, c.who);
    return [204, undefined];
  },

  "GET /audit": async (c) => {
    personOf(c);
    needManager(c);
    return [200, z.array(AuditView).parse(await listAudit(c.db, c.who.org))];
  },
};

// --- Server ---

const send = (res: ServerResponse, status: number, payload: unknown) =>
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(payload));

function statusOf(err: unknown): number {
  if (err instanceof z.ZodError || err instanceof SyntaxError) return 400;
  if (err instanceof AuthError) return 401;
  if (err instanceof ForbiddenError) return 403;
  if (err instanceof NotFoundError) return 404;
  if (err instanceof ConflictError) return 409;
  if (err instanceof KeyRefusedError) return 422;
  if (err instanceof AddressRefusedError) return 400;
  if (err instanceof ConnectorRefused) return err.status;
  return 500;
}

/** How often an open stream asks the database for new events. A read is cheap, so the wait is short. */
export const ServerConfig = z.object({
  pollMs: z.number().int().positive().default(150),
  /** P7.1 D6, B-47: the header that carries the client's address when a tunnel sits in front. Set it only where nothing else can reach the port. */
  clientIpHeader: z.string().toLowerCase().optional(),
  /** The address the browser and the CLI use, named in the installer (P13.1 D10). Without it, the installer names the request's host. */
  publicUrl: z.url().transform((url) => url.replace(/\/+$/, "")).optional(),
  /** P16.1 D3: how long a device's poll is held open for a command before it returns 204. */
  deviceHoldMs: z.number().int().positive().default(25_000),
  /** The directory with install.sh and agentbase.tgz, which the image builds (P13.1 D10). Without it, the installer is not served. */
  cliDir: z.string().optional(),
  /** P18.2: the model proxy an interactive session's sandbox calls. Without it, interactive sessions are refused. */
  modelProxyUrl: z.url().optional(),
  /** P18.2 D1: how long an interactive session's lease lasts without a renewal (the worker's lease, AGENTBASE_LEASE_MS). */
  leaseMs: z.number().int().positive().default(30_000),
});

/** The installer and the CLI package are public: `curl <address>/install.sh | sh` runs before anyone has a token (P13.1 D10). */
const INSTALL_FILES: Record<string, string> = { "/install.sh": "install.sh", "/cli/agentbase.tgz": "agentbase.tgz" };
const INSTALL_MARKER = "__AGENTBASE_URL__";

async function serveInstall(req: IncomingMessage, res: ServerResponse, name: string, cliDir: string | undefined, publicUrl: string | undefined) {
  const file = cliDir ? await readFile(join(cliDir, name)).catch(() => undefined) : undefined;
  if (!file) return void send(res, 404, { error: "not found" });
  if (name.endsWith(".tgz")) return void res.writeHead(200, { "content-type": "application/gzip" }).end(file);
  // The script names the address it was fetched from, so the command it installs points there.
  const base = publicUrl ?? `http://${new URL(`http://${req.headers.host ?? ""}`).host}`;
  res.writeHead(200, { "content-type": "text/x-shellscript" }).end(file.toString("utf8").replaceAll(INSTALL_MARKER, base));
}

export function createServer(db: Db, { secret, probe = checkKey, google, env = {}, fetch: sendHttp = fetch, resolve = systemResolver, ...options }:
  { secret: Buffer; probe?: Probe; google?: GoogleConfig; env?: Env; fetch?: typeof fetch; resolve?: Resolver } & z.input<typeof ServerConfig>): Server {
  const { pollMs, clientIpHeader, publicUrl, cliDir, deviceHoldMs, modelProxyUrl, leaseMs } = ServerConfig.parse(options);
  const context = EpochConfig.parse(options);
  // P18.2 D1: the planner reads the same connector addresses a turn does, from this process's env (the `api` role).
  const launch = modelProxyUrl ? { modelProxyUrl, tools: { env }, memory: MemoryConfig.parse(options), leaseMs } : null;
  const flows = new Map<string, Flow>();
  return httpServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (req.method === "GET" && url.pathname === "/health") return void send(res, 200, { ok: true }); // P7.1 B-46: the container's liveness check
      const installFile = req.method === "GET" ? INSTALL_FILES[url.pathname] : undefined;
      if (installFile) return void (await serveInstall(req, res, installFile, cliDir, publicUrl));
      // Login and the CLI handoff come before the bearer check: they are how a bearer token is obtained (P1.4).
      const open = authRoutes[`${req.method} ${url.pathname}`];
      if (open) return void (await open({ db, req, res, url, secret, google, fetch: sendHttp, ip: String((clientIpHeader && req.headers[clientIpHeader]) || req.socket.remoteAddress || "") }));

      const bearer = req.headers.authorization?.replace(/^Bearer /, "") ?? "";
      // P16.1 D3: a device's daemon authenticates with its own token, on its two routes only.
      const deviceRoute: DeviceRoute | undefined = req.method === "POST" ? DEVICE_ROUTES[url.pathname] : undefined;
      if (deviceRoute) {
        const device = await deviceByToken(db, bearer);
        if (!device) return void send(res, 401, { error: "unauthorized" });
        return void send(res, ...(await deviceRoute({ db, device, req, holdMs: deviceHoldMs, pollMs })));
      }
      const who = await principal(db, bearer);
      if (!who) return void send(res, 401, { error: "unauthorized" });

      const [, collection, id, action] = url.pathname.split("/");
      // A device flow's path has two ids: its connector, then the flow (P15.2 D10).
      const flow = collection === "connect" ? action : undefined;
      const key = flow ? "connect/:id/:flow" : [collection, id && ":id", action].filter(Boolean).join("/");
      const route = routes[`${req.method} /${key}`];
      if (!route) return void send(res, 404, { error: "not found" });

      const reply = await route({
        db, who, secret, probe, url, req, res, pollMs, env, flows, sendHttp, context, launch,
        id: id ? (IdOf[collection ?? ""] ?? Id).parse(id) : "",
        flow: flow ? Id.parse(flow) : "", resolve,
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
}
