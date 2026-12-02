// Session API (P1.3), with the org, member, invite, key and audit routes of P9.1. Requests are parsed with zod, responses are
// zod-parsed rows, and every call acts as the person its token or key names, in the org it names (P9.1 L1).

import { createServer as httpServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { json } from "node:stream/consumers";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { applyAgentSpec } from "../agent-spec/apply.ts";
import { ConnectionName, DEFAULT_CONNECTION, parseSandboxRecord, PROVIDERS, SandboxId } from "../agent-spec/index.ts";
import { authRoutes } from "../auth/routes.ts";
import { AuthError } from "../auth/auth.ts";
import { ModelProvider, scrub } from "../credentials/credentials.ts";
import { seal } from "../credentials/vault.ts";
import { checkKey } from "../sandbox/index.ts";
import { ClaudeToken, DEFAULT_KEY_DAYS, Email, KeyDays, KeyView, MemberView, Message, Org, ProviderConnection, Role, Session, InviteView, AuditView, ModelKeyView } from "../storage/entities.ts";
import {
  addMember, audit, changeRole, connectSubscription, ConflictError, createInvite, createKey, createOrgFor, createSandbox, createSession, deleteSandbox,
  ForbiddenError, getSandbox, getSession, InviteDays, listAgents, listAudit, listConnections, listEvents, listInvites, listKeys, listMembers,
  listModelKeys, listOrgs, listSandboxes, NotFoundError, pgAgentStore, principal, putConnection, putModelKey, redeemInvite, removeConnection,
  removeMember, removeModelKey, revokeInvite, revokeKey, sendMessage, stopSession, switchOrg, type Db, type Who,
} from "../storage/store.ts";

// --- Request and response shapes ---

const Apply = z.strictObject({ yaml: z.string().min(1) });
const Send = z.strictObject({ message: z.string(), idempotency_key: z.string().min(1).max(255).optional() });
const Create = z.union([Send.extend({ agent: z.string().min(1) }), Send.extend({ version_id: z.string().min(1) })]);
const SessionView = Session.pick({ id: true, agent_version_id: true, status: true, created_at: true });
const MessageView = Message.pick({ id: true, session_id: true, text: true, state: true });
const LastEventId = z.string().regex(/^\d+$/).transform(Number).default(0);
const Id = z.uuid();
// P3.3 Q14: a claude setup-token is one-year (B-18), so the expected expiry is a year from now until the real one is read.
const Subscribe = z.strictObject({ provider: z.literal("anthropic"), token: ClaudeToken });
const SUBSCRIPTION_MS = 365 * 24 * 60 * 60 * 1000;
// P5.1 D7: the record's fields are checked by parseSandboxRecord, so the body only needs its id here.
const SandboxCreate = z.looseObject({ id: SandboxId });
// P8.1 D2: the key arrives once, in this body, and is never returned. Its shape is checked by the provider (D4).
const ProviderAdd = z.strictObject({ provider: z.enum(PROVIDERS), name: ConnectionName.default(DEFAULT_CONNECTION), key: z.string().min(1) });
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
const Me = z.object({ org: z.uuid(), user: z.uuid().nullable(), role: Role.nullable(), via: z.enum(["token", "key"]) });
/** Ids in the path, by collection. A sandbox's is its name; a provider's is the provider itself; a model key's is its provider. */
const IdOf: Record<string, z.ZodType<string>> = { sandboxes: SandboxId, providers: z.enum(PROVIDERS), "model-keys": ModelProvider };

// --- Routes ---

/** `secret` seals stored keys and tokens. `who` is the caller: its person, its role and whether a token or a key was used. */
type Probe = typeof checkKey;
interface Ctx { db: Db; who: Who; secret: Buffer; probe: Probe; id: string; url: URL; req: IncomingMessage; res: ServerResponse; pollMs: number }

/** P8.1 D4: the provider refused the key. The message is the provider's, with the key removed from it. */
class KeyRefusedError extends Error {}
type Reply = [status: number, body: unknown];

const body = <T extends z.ZodType>(c: Ctx, schema: T) => json(c.req).then((raw) => schema.parse(raw));

/** The statuses a session never leaves (P1.3 D3). */
const ENDED = ["stopped", "failed"];
const MANAGERS: Role[] = ["owner", "admin"];

/** P9.1 D2: the owner and the admin run the org's people, providers and keys. */
const manager = (who: Who) => who.role !== null && MANAGERS.includes(who.role);
/** P9.1 D2, D4: a key never manages members, keys or providers. Only a person does. Returns the person. */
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

const routes: Record<string, (c: Ctx) => Promise<Reply | void>> = {
  "GET /me": async (c) => [200, Me.parse(c.who)],

  "POST /agents": async (c) => {
    const result = await applyAgentSpec(pgAgentStore(c.db), c.who.org, (await body(c, Apply)).yaml);
    return [result.ok ? 200 : 422, result];
  },
  "GET /agents": async (c) => [200, await listAgents(c.db, c.who.org)],

  "POST /sessions": async (c) => {
    const { message, idempotency_key, ...target } = await body(c, Create);
    return [201, SessionView.parse(await createSession(c.db, c.who.org, target, message, idempotency_key, c.who.user))];
  },
  "GET /sessions/:id": async (c) => {
    const session = await getSession(c.db, c.who.org, c.id);
    if (!seesSession(session, c.who)) throw new NotFoundError("not found");
    return [200, SessionView.parse(session)];
  },
  "POST /sessions/:id/messages": async (c) => {
    const session = await getSession(c.db, c.who.org, c.id);
    if (!ownsSession(session, c.who)) throw new NotFoundError("not found");
    const { message, idempotency_key } = await body(c, Send);
    return [202, MessageView.parse(await sendMessage(c.db, c.who.org, c.id, message, idempotency_key, c.who.user))];
  },
  "POST /sessions/:id/stop": async (c) => {
    if (!seesSession(await getSession(c.db, c.who.org, c.id), c.who)) throw new NotFoundError("not found");
    return [200, SessionView.parse(await stopSession(c.db, c.who.org, c.id))];
  },
  "GET /sessions/:id/events": stream,

  "POST /sandboxes": async (c) => {
    const { id, ...block } = await body(c, SandboxCreate);
    const parsed = parseSandboxRecord(block);
    if (!parsed.ok) return [422, { error: "invalid sandbox", issues: parsed.issues.map((i) => ({ path: [i.path], message: i.message })) }];
    const { sandbox, created } = await createSandbox(c.db, c.who.org, id, parsed.sandbox);
    return [created ? 201 : 200, sandbox];
  },
  "GET /sandboxes": async (c) => [200, await listSandboxes(c.db, c.who.org)],
  "GET /sandboxes/:id": async (c) => [200, await getSandbox(c.db, c.who.org, c.id)],
  "DELETE /sandboxes/:id": async (c) => {
    await deleteSandbox(c.db, c.who.org, c.id);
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

  "GET /providers": async (c) => [200, await listConnections(c.db, c.who.org)],
  "POST /providers": async (c) => {
    const user = personOf(c);
    needManager(c);
    const { provider, name, key } = await body(c, ProviderAdd);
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
  return 500;
}

/** How often an open stream asks the database for new events. A read is cheap, so the wait is short. */
export const ServerConfig = z.object({
  pollMs: z.number().int().positive().default(150),
  /** P7.1 D6, B-47: the header that carries the client's address when a tunnel sits in front. Set it only where nothing else can reach the port. */
  clientIpHeader: z.string().toLowerCase().optional(),
});

export function createServer(db: Db, { secret, probe = checkKey, ...options }: { secret: Buffer; probe?: Probe } & z.input<typeof ServerConfig>): Server {
  const { pollMs, clientIpHeader } = ServerConfig.parse(options);
  return httpServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (req.method === "GET" && url.pathname === "/health") return void send(res, 200, { ok: true }); // P7.1 B-46: the container's liveness check
      // Login and the CLI handoff come before the bearer check: they are how a bearer token is obtained (P1.4).
      const open = authRoutes[`${req.method} ${url.pathname}`];
      if (open) return void (await open({ db, req, res, url, ip: String((clientIpHeader && req.headers[clientIpHeader]) || req.socket.remoteAddress || "") }));

      const who = await principal(db, req.headers.authorization?.replace(/^Bearer /, "") ?? "");
      if (!who) return void send(res, 401, { error: "unauthorized" });

      const [, collection, id, action] = url.pathname.split("/");
      const route = routes[`${req.method} /${[collection, id && ":id", action].filter(Boolean).join("/")}`];
      if (!route) return void send(res, 404, { error: "not found" });

      const reply = await route({
        db, who, secret, probe, url, req, res, pollMs,
        id: id ? (IdOf[collection ?? ""] ?? Id).parse(id) : "",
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
