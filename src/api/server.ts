// Session API (P1.3): six calls and one SSE stream. Requests are parsed with zod, responses are zod-parsed rows,
// and every call runs as the org its API key belongs to (P1.2 L2).

import { createServer as httpServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { json } from "node:stream/consumers";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { applyAgentSpec } from "../agent-spec/apply.ts";
import { authRoutes } from "../auth/routes.ts";
import { AuthError } from "../auth/auth.ts";
import { Message, Session } from "../storage/entities.ts";
import {
  ConflictError, NotFoundError, authenticate, createSession, getSession, listAgents, listEvents, pgAgentStore, sendMessage, stopSession,
  type Db,
} from "../storage/store.ts";

// --- Request and response shapes ---

const Apply = z.strictObject({ yaml: z.string().min(1) });
const Send = z.strictObject({ message: z.string(), idempotency_key: z.string().min(1).max(255).optional() });
const Create = z.union([Send.extend({ agent: z.string().min(1) }), Send.extend({ version_id: z.string().min(1) })]);
const SessionView = Session.pick({ id: true, agent_version_id: true, status: true, created_at: true });
const MessageView = Message.pick({ id: true, session_id: true, text: true, state: true });
const LastEventId = z.string().regex(/^\d+$/).transform(Number).default(0);
const Id = z.uuid();

// --- Routes ---

interface Ctx { db: Db; org: string; id: string; req: IncomingMessage; res: ServerResponse; pollMs: number }
type Reply = [status: number, body: unknown];

const body = <T extends z.ZodType>(c: Ctx, schema: T) => json(c.req).then((raw) => schema.parse(raw));

/** D2: stored events after the client's last id, then new ones. The rows are the truth; the wait only sets how soon they show. */
async function stream({ db, org, id, req, res, pollMs }: Ctx): Promise<void> {
  let after = LastEventId.parse(req.headers["last-event-id"]);
  let session = await getSession(db, org, id);
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  while (!res.closed) {
    const events = await listEvents(db, org, id, after);
    for (const e of events) {
      res.write(`id: ${e.seq}\nevent: ${e.kind}\ndata: ${JSON.stringify(e)}\n\n`);
      after = e.seq;
    }
    if (!events.length) {
      // The status was read before the events, so a stopped or failed session with nothing left is finished (L2).
      if (session.status === "stopped" || session.status === "failed") break;
      res.write(": keepalive\n\n");
      await sleep(pollMs);
    }
    session = await getSession(db, org, id);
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
    return [201, SessionView.parse(await createSession(c.db, c.org, target, message, idempotency_key))];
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

export function createServer(db: Db, { pollMs = 1000 } = {}): Server {
  return httpServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      // Login and the CLI handoff come before the bearer check: they are how a bearer token is obtained (P1.4).
      const open = authRoutes[`${req.method} ${url.pathname}`];
      if (open) return void (await open({ db, req, res, url, ip: req.socket.remoteAddress ?? "" }));

      const org = await authenticate(db, req.headers.authorization?.replace(/^Bearer /, "") ?? "");
      if (!org) return void send(res, 401, { error: "unauthorized" });

      const [, collection, id, action] = url.pathname.split("/");
      const route = routes[`${req.method} /${[collection, id && ":id", action].filter(Boolean).join("/")}`];
      if (!route) return void send(res, 404, { error: "not found" });

      const reply = await route({ db, org, id: id ? Id.parse(id) : "", req, res, pollMs });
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
