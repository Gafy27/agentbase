// Session API (P1.3): six calls and one SSE stream. Requests are parsed with zod, responses are zod-parsed rows,
// and every call runs as the org its API key belongs to (P1.2 L2).

import { createServer as httpServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { json } from "node:stream/consumers";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { applyAgentSpec } from "../agent-spec/apply.ts";
import { authRoutes } from "../auth/routes.ts";
import { AuthError } from "../auth/auth.ts";
import { seal } from "../credentials/vault.ts";
import { ClaudeToken, Message, Session } from "../storage/entities.ts";
import {
  ConflictError, NotFoundError, connectSubscription, createSession, getSession, listAgents, listEvents, pgAgentStore, principal,
  sendMessage, stopSession, type Db,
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

// --- Routes ---

/** `user` is the person behind a CLI token, or null for an organization API key. `secret` seals stored subscription tokens. */
interface Ctx { db: Db; org: string; user: string | null; secret: Buffer; id: string; req: IncomingMessage; res: ServerResponse; pollMs: number }
type Reply = [status: number, body: unknown];

const body = <T extends z.ZodType>(c: Ctx, schema: T) => json(c.req).then((raw) => schema.parse(raw));

/** The statuses a session never leaves (P1.3 D3). */
const ENDED = ["stopped", "failed"];

/** D2: stored events after the client's last id, then new ones. The rows are the truth; the wait only sets how soon they show. */
async function stream({ db, org, id, req, res, pollMs }: Ctx): Promise<void> {
  let after = LastEventId.parse(req.headers["last-event-id"]);
  await getSession(db, org, id); // a missing or foreign session is refused before the stream opens
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  while (!res.closed) {
    let events = await listEvents(db, org, id, after);
    if (!events.length) {
      // Nothing new: read the status after the empty list. If the session has ended, read the list once more, after the
      // status, so no event stored before the end is left out (L2). A running session just waits.
      if (!ENDED.includes((await getSession(db, org, id)).status)) {
        res.write(": keepalive\n\n");
        await sleep(pollMs);
        continue;
      }
      events = await listEvents(db, org, id, after);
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
  "POST /agents": async (c) => {
    const result = await applyAgentSpec(pgAgentStore(c.db), c.org, (await body(c, Apply)).yaml);
    return [result.ok ? 200 : 422, result];
  },
  "GET /agents": async (c) => [200, await listAgents(c.db, c.org)],
  "POST /sessions": async (c) => {
    const { message, idempotency_key, ...target } = await body(c, Create);
    return [201, SessionView.parse(await createSession(c.db, c.org, target, message, idempotency_key, c.user))];
  },
  "POST /subscriptions": async (c) => {
    if (!c.user) throw new AuthError("a subscription is connected by a person: run login first");
    const { provider, token } = await body(c, Subscribe);
    const expiresAt = new Date(Date.now() + SUBSCRIPTION_MS);
    await connectSubscription(c.db, c.user, provider, seal(c.secret, token), expiresAt);
    return [201, { provider, expires_at: expiresAt.toISOString() }]; // the token is never sent back
  },
  "GET /sessions/:id": async (c) => [200, SessionView.parse(await getSession(c.db, c.org, c.id))],
  "POST /sessions/:id/messages": async (c) => {
    const { message, idempotency_key } = await body(c, Send);
    return [202, MessageView.parse(await sendMessage(c.db, c.org, c.id, message, idempotency_key))];
  },
  "POST /sessions/:id/stop": async (c) => [200, SessionView.parse(await stopSession(c.db, c.org, c.id))],
  "GET /sessions/:id/events": stream,
};

// --- Server ---

const send = (res: ServerResponse, status: number, payload: unknown) =>
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(payload));

function statusOf(err: unknown): number {
  if (err instanceof z.ZodError || err instanceof SyntaxError) return 400;
  if (err instanceof AuthError) return 401;
  if (err instanceof NotFoundError) return 404;
  if (err instanceof ConflictError) return 409;
  return 500;
}

/** How often an open stream asks the database for new events. A read is cheap, so the wait is short. */
export const ServerConfig = z.object({ pollMs: z.number().int().positive().default(150) });

export function createServer(db: Db, { secret, ...options }: { secret: Buffer } & z.input<typeof ServerConfig>): Server {
  const { pollMs } = ServerConfig.parse(options);
  return httpServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      // Login and the CLI handoff come before the bearer check: they are how a bearer token is obtained (P1.4).
      const open = authRoutes[`${req.method} ${url.pathname}`];
      if (open) return void (await open({ db, req, res, url, ip: req.socket.remoteAddress ?? "" }));

      const who = await principal(db, req.headers.authorization?.replace(/^Bearer /, "") ?? "");
      if (!who) return void send(res, 401, { error: "unauthorized" });

      const [, collection, id, action] = url.pathname.split("/");
      const route = routes[`${req.method} /${[collection, id && ":id", action].filter(Boolean).join("/")}`];
      if (!route) return void send(res, 404, { error: "not found" });

      const reply = await route({ db, org: who.org, user: who.user, secret, id: id ? Id.parse(id) : "", req, res, pollMs });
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
