// The local server: the control plane's API (src/api/routes.ts) on node:http, plus what only a Node process has: the terminal's websocket,
// the repeating jobs (src/adapters/jobs-node.ts) and the close of the relays. This file is the Node adapter; routes.ts knows nothing of it.

import { createServer as httpServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { WebSocketServer } from "ws";
import { relayHubsOf } from "../ades/registry.ts";
import { nodeJobs } from "../adapters/jobs-node.ts";
import { toolSweep } from "../composio/sweep.ts";
import { githubKeeper } from "../connectors/github/keep.ts";
import { idleCheck } from "../session/idle.ts";
import { adapterOf } from "../session/interactive.ts";
import { serveTerminal } from "../session/terminal.ts";
import type { Db } from "../storage/store.ts";
import { createApi, type ApiDeps } from "./routes.ts";

/** The request as the web Request the routes take. The body is read whole, as the routes read it. */
async function toRequest(req: IncomingMessage, signal: AbortSignal): Promise<Request> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const method = req.method ?? "GET";
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(", ") : value);
  }
  const body = chunks.length > 0 && method !== "GET" && method !== "HEAD" ? Buffer.concat(chunks) : undefined;
  return new Request(new URL(req.url ?? "/", "http://localhost"), { method, headers, body, signal });
}

/** The response written as it comes: its status and headers, then each chunk of its body (a stream stays open until it ends). */
async function sendResponse(res: ServerResponse, response: Response): Promise<void> {
  res.writeHead(response.status, Object.fromEntries(response.headers));
  if (response.body === null) return void res.end();
  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    res.write(value);
  }
  res.end();
}

/** The local server over one database. `idle` starts the repeating jobs (the idle check, the tool sweep, the GitHub keeper) while it listens. */
export function createServer(db: Db, deps: ApiDeps & { idle?: boolean }): Server {
  const { config, secret, idle = false, router = null } = deps;
  const relays = deps.relays ?? relayHubsOf(config, secret);
  const api = createApi(db, { ...deps, router, relays });
  const terminals = new WebSocketServer({ noServer: true });

  const server = httpServer(async (req, res) => {
    // The client going away aborts the request: an event stream reads the signal and ends.
    const abort = new AbortController();
    res.on("close", () => abort.abort());
    try {
      await sendResponse(res, await api.handle(await toRequest(req, abort.signal)));
    } catch (err) {
      console.error(err);
      // A body that failed half way cannot be answered with a status any more: the connection is closed.
      if (res.headersSent) res.destroy();
      else res.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({ error: "internal error" }));
    }
  });

  // The websocket terminal (src/session/terminal.ts). The token is checked before the upgrade, so a refused client gets a 401 and nothing else.
  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname !== "/agent-session/terminal") return void socket.destroy();
    if (!api.allows(req.headers.authorization?.replace(/^Bearer /, "") ?? "")) {
      return void socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
    }
    terminals.handleUpgrade(req, socket, head, (ws) => void serveTerminal(ws, db, api.session, api.user, Object.fromEntries(url.searchParams), api.commands));
  });

  if (idle) {
    const jobs = nodeJobs();
    const check = idleCheck(db, api.session, api.user, config);
    // The tool sweep brings the agents' tool entries in step on the running machines (src/composio/sweep.ts). Its state is in the database.
    const sweep = toolSweep({
      db, router, composio: config.composio,
      runner: (owner, machine) => {
        const adapter = adapterOf(db, api.session, owner, machine);
        const id = machine.provider_sandbox_id!;
        return (command) => adapter.run(id, command);
      },
    });
    // GitHub App sign-ins are renewed before their token ends, and each renewed token reaches the running sandboxes (src/connectors/github/keep.ts).
    const keeper = githubKeeper({
      db, secret, sweepSeconds: config.github.renewSweepSeconds,
      runner: (owner, machine) => {
        const adapter = adapterOf(db, api.session, owner, machine);
        const id = machine.provider_sandbox_id!;
        return (command) => adapter.run(id, command);
      },
    });
    server.on("listening", () => {
      check.start(jobs);
      sweep.start();
      keeper.start();
      void restoreRelays(db, session, config, relays);
    });
    server.on("close", () => {
      check.stop();
      jobs.stop();
      sweep.stop();
      keeper.stop();
      for (const relay of relays.values()) void relay.close();
    });
  }
  return server;
}
