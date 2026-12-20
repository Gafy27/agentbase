// The route table. Two kinds of route. The API is the contract's (src/contract/routes.ts): every route in it has an access rule (`rules`)
// and a handler (`handlers`), and the compiler checks both are complete, so a route cannot be added without them. The Worker-only routes
// (sign-in, the account, API tokens, the operator's routes, the health check and the terminal) are not in the contract, so they are listed
// here with their own rule. access.ts checks each rule before a handler runs.
import { routeKey, type Handlers, type Key } from "../../src/contract/routes.ts";
import { NOT_ON_WORKER } from "../../src/contract/worker.ts";
import { NOT_AVAILABLE } from "../../src/contract/errors.ts";
import { callback, cliLogin, login, refresh, token } from "./auth";
import { deleteAccount, logout } from "./account";
import { createToken, listTokens, revokeToken } from "./api";
import { listAgents } from "./agents";
import {
  createMachine, deleteMachine, getMachine, listMachines, listSandboxProviders, pauseMachine, resumeMachine,
} from "./machines";
import { createConnection, deleteConnection, listConnections, listConnectors, readSignIn, startSignIn } from "./connections";
import { createProvider, createSubscription, deleteProvider, listProviders, listSubscriptions } from "./providers";
import { backupUser, restoreBackup } from "./backups";
import { terminal } from "./terminal";
import { HttpError } from "./http";
import type { AuthRule, RouteContext } from "./access";
import type { Scope } from "./tokens";

/** A route the contract does not name: the Worker's own, with its rule and a handler that answers a Response. */
export interface Route {
  method: "GET" | "POST" | "DELETE";
  path: string;
  auth: AuthRule;
  handler: (ctx: RouteContext) => Promise<Response>;
}

const PUBLIC = { kind: "public" } as const;
const REFRESH = { kind: "refresh" } as const;
const SESSION = { kind: "session" } as const;
const OPERATOR = { kind: "operator" } as const;
const scope = (name: Scope): AuthRule => ({ kind: "scope", scope: name });

/** The Worker's own routes. The contract's routes are below. */
export const workerRoutes: Route[] = [
  { method: "GET", path: "/health", auth: PUBLIC, handler: async () => Response.json({ ok: true }) },
  { method: "GET", path: "/auth/login", auth: PUBLIC, handler: login },
  { method: "GET", path: "/auth/cli", auth: PUBLIC, handler: cliLogin },
  { method: "GET", path: "/auth/callback", auth: PUBLIC, handler: callback },
  { method: "POST", path: "/auth/token", auth: PUBLIC, handler: token },
  { method: "POST", path: "/auth/refresh", auth: REFRESH, handler: refresh },
  { method: "POST", path: "/auth/logout", auth: SESSION, handler: logout },
  { method: "DELETE", path: "/account", auth: scope("admin"), handler: deleteAccount },
  { method: "GET", path: "/tokens", auth: scope("admin"), handler: listTokens },
  { method: "POST", path: "/tokens", auth: scope("admin"), handler: createToken },
  { method: "DELETE", path: "/tokens/:id", auth: scope("admin"), handler: revokeToken },
  // Operator routes (P6.3). They take OPERATOR_KEY, never a user's token. Restore is refused while a turn runs.
  { method: "POST", path: "/operator/backup", auth: OPERATOR, handler: backupUser },
  { method: "POST", path: "/operator/restore", auth: OPERATOR, handler: restoreBackup },
  // A websocket upgrade (P5.1): the terminal of one session on one machine. The Worker checks it; the user's object relays the pty.
  { method: "GET", path: "/agent-session/terminal", auth: scope("sessions:write"), handler: terminal },
];

/** The access rule of every contract route. A route without one does not compile. */
export const rules: Record<Key, AuthRule> = {
  "GET /machines": scope("machines:read"),
  "POST /machines": scope("machines:write"),
  "GET /machines/:id": scope("machines:read"),
  "DELETE /machines/:id": scope("machines:write"),
  "POST /machines/:id/pause": scope("machines:write"),
  "POST /machines/:id/resume": scope("machines:write"),
  "POST /machines/:id/check": scope("machines:write"),
  "GET /machines/:id/sessions": scope("machines:read"),
  "POST /machines/:id/install-ade": scope("machines:write"),
  "POST /machines/:id/pair-ade": scope("machines:write"),
  "GET /providers": scope("providers:write"),
  "POST /providers": scope("providers:write"),
  "DELETE /providers/:id": scope("providers:write"),
  "GET /sandbox-providers": scope("machines:read"),
  "GET /agents": scope("machines:read"),
  "GET /subscriptions": scope("providers:write"),
  "POST /subscriptions": scope("providers:write"),
  "GET /connectors": scope("connections:write"),
  "GET /connections": scope("connections:write"),
  "POST /connections": scope("connections:write"),
  "DELETE /connections/:id": scope("connections:write"),
  "POST /connections/:id/sign-in": scope("connections:write"),
  "POST /connections/sign-ins/:id": scope("connections:write"),
  "GET /git/repos": scope("connections:write"),
  "GET /ades": scope("machines:read"),
  "GET /tools": scope("connections:write"),
  "GET /tools/catalog": scope("connections:write"),
  "GET /tools/connected": scope("connections:write"),
  "POST /tools/:id/enable": scope("connections:write"),
  "DELETE /tools/:id": scope("connections:write"),
  "POST /tools/:id/connect": scope("connections:write"),
  "POST /agent-session": scope("sessions:write"),
  "POST /agent-session/ssh": scope("sessions:write"),
  "POST /agent-session/end": scope("sessions:write"),
  "POST /agent-sessions": scope("sessions:write"),
  "GET /agent-sessions/:id": scope("sessions:write"),
  "POST /agent-sessions/:id/model": scope("sessions:write"),
  "POST /agent-sessions/:id/turns": scope("sessions:write"),
  "GET /agent-sessions/:id/events": scope("sessions:write"),
  "POST /agent-sessions/:id/approvals": scope("sessions:write"),
  "POST /agent-sessions/:id/cancel": scope("sessions:write"),
  "POST /agent-sessions/:id/end": scope("sessions:write"),
  "POST /device/poll": scope("machines:write"),
  "POST /device/result": scope("machines:write"),
};

/** A route the Worker does not serve yet: it answers 404 NOT_AVAILABLE, after its rule has let the caller through. */
const notOnWorker = async (): Promise<never> => {
  throw new HttpError(404, NOT_AVAILABLE);
};

/**
 * The handler of every contract route. Each one is typed by the contract: its input is the parsed params, query and body, and its
 * answer is the reply shape. A route the Worker does not serve is listed with notOnWorker, so no route is left out by accident.
 */
export const handlers: Handlers<RouteContext> = {
  "GET /machines": listMachines,
  "POST /machines": createMachine,
  "GET /machines/:id": getMachine,
  "DELETE /machines/:id": deleteMachine,
  "POST /machines/:id/pause": pauseMachine,
  "POST /machines/:id/resume": resumeMachine,
  "POST /machines/:id/check": notOnWorker,
  "GET /machines/:id/sessions": notOnWorker,
  "POST /machines/:id/install-ade": notOnWorker,
  "POST /machines/:id/pair-ade": notOnWorker,
  "GET /providers": listProviders,
  "POST /providers": createProvider,
  "DELETE /providers/:id": deleteProvider,
  "GET /sandbox-providers": listSandboxProviders,
  "GET /agents": listAgents,
  "GET /subscriptions": listSubscriptions,
  "POST /subscriptions": createSubscription,
  "GET /connectors": listConnectors,
  "GET /connections": listConnections,
  "POST /connections": createConnection,
  "DELETE /connections/:id": deleteConnection,
  "POST /connections/:id/sign-in": startSignIn,
  "POST /connections/sign-ins/:id": readSignIn,
  "GET /git/repos": notOnWorker,
  "GET /ades": notOnWorker,
  "GET /tools": notOnWorker,
  "GET /tools/catalog": notOnWorker,
  "GET /tools/connected": notOnWorker,
  "POST /tools/:id/enable": notOnWorker,
  "DELETE /tools/:id": notOnWorker,
  "POST /tools/:id/connect": notOnWorker,
  "POST /agent-session": notOnWorker,
  "POST /agent-session/ssh": notOnWorker,
  "POST /agent-session/end": notOnWorker,
  "POST /agent-sessions": notOnWorker,
  "GET /agent-sessions/:id": notOnWorker,
  "POST /agent-sessions/:id/model": notOnWorker,
  "POST /agent-sessions/:id/turns": notOnWorker,
  "GET /agent-sessions/:id/events": notOnWorker,
  "POST /agent-sessions/:id/approvals": notOnWorker,
  "POST /agent-sessions/:id/cancel": notOnWorker,
  "POST /agent-sessions/:id/end": notOnWorker,
  "POST /device/poll": notOnWorker,
  "POST /device/result": notOnWorker,
};

/** The keys the table above marks as not served: they must be exactly NOT_ON_WORKER, so the list and the table cannot disagree. */
export const notServedKeys = (Object.keys(handlers) as Key[]).filter((key) => handlers[key] === notOnWorker);
if (notServedKeys.length !== NOT_ON_WORKER.length || NOT_ON_WORKER.some((key) => !notServedKeys.includes(key))) {
  throw new Error("cloud/src/routes.ts marks a different set of routes as not served than src/contract/worker.ts lists");
}

export type Match =
  | { kind: "worker"; route: Route; params: Record<string, string> }
  | { kind: "contract"; key: Key; params: Record<string, string> }
  | "method-not-allowed"
  | null;

/** Matches a request to a Worker route or a contract route. null: no such path (404). "method-not-allowed": the path exists under another method (405). */
export function matchRoute(method: string, pathname: string): Match {
  let pathExists = false;
  for (const route of workerRoutes) {
    const params = matchPath(route.path, pathname);
    if (!params) continue;
    pathExists = true;
    if (route.method === method) return { kind: "worker", route, params };
  }
  const found = routeKey(method, pathname);
  if (found && found !== "method-not-allowed") return { kind: "contract", key: found.key, params: found.params };
  if (found === "method-not-allowed") pathExists = true;
  return pathExists ? "method-not-allowed" : null;
}

/** Matches a path segment by segment. A segment starting with ':' is a parameter. */
function matchPath(pattern: string, pathname: string): Record<string, string> | null {
  const want = pattern.split("/");
  const got = pathname.split("/");
  if (want.length !== got.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < want.length; i++) {
    if (want[i].startsWith(":")) params[want[i].slice(1)] = got[i];
    else if (want[i] !== got[i]) return null;
  }
  return params;
}

