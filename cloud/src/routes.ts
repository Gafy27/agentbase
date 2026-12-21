// The route table: the only place a route exists. The Worker dispatches from it and checks each entry's access rule (access.ts).
// An entry without a rule does not parse, and test/routes.test.ts fails on it.
import { callback, cliLogin, login, refresh, token } from "./auth";
import { deleteAccount, logout } from "./account";
import { createToken, listTokens, revokeToken } from "./api";
import { listAgents } from "./agents";
import { checkMachine, createMachine, deleteMachine, getMachine, listMachines, listSandboxProviders, listSessions, pauseMachine, resumeMachine } from "./machines";
import { startSession, startTurn, streamEvents } from "./turns";
import { createAgentSession, cancelAgentSession, endAgentSession, readAgentSession, setAgentSessionModel } from "./agent-sessions";
import { endInteractive, startInteractive } from "./interactive";
import { answerApproval } from "./approvals";
import { createProvider, createSubscription, deleteProvider, listProviders, listSubscriptions } from "./providers";
import { createConnection, deleteConnection, listConnections, listConnectors, readSignIn, startSignIn } from "./connections";
import { backupUser, restoreBackup } from "./backups";
import { terminal } from "./terminal";
import type { AuthRule, RouteContext } from "./access";
import type { Scope } from "./tokens";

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

export const routes: Route[] = [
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
  { method: "GET", path: "/machines", auth: scope("machines:read"), handler: listMachines },
  { method: "GET", path: "/machines/:id", auth: scope("machines:read"), handler: getMachine },
  { method: "POST", path: "/machines", auth: scope("machines:write"), handler: createMachine },
  { method: "DELETE", path: "/machines/:id", auth: scope("machines:write"), handler: deleteMachine },
  { method: "POST", path: "/machines/:id/pause", auth: scope("machines:write"), handler: pauseMachine },
  { method: "POST", path: "/machines/:id/resume", auth: scope("machines:write"), handler: resumeMachine },
  { method: "POST", path: "/machines/:id/check", auth: scope("machines:write"), handler: checkMachine },
  { method: "GET", path: "/machines/:id/sessions", auth: scope("machines:read"), handler: listSessions },
  // Interactive sessions: a terminal session on a machine (POST /agent-session), attached through the pty relay below. Its end reads the login back.
  { method: "POST", path: "/agent-session", auth: scope("sessions:write"), handler: startInteractive },
  { method: "POST", path: "/agent-session/end", auth: scope("sessions:write"), handler: endInteractive },
  // Agent sessions and turns (P4.1). A turn runs in the sandbox; its events are read from the stream. There is no read-only session scope yet.
  // POST /machines/:id/sessions is the Worker's own form; POST /agent-sessions is the local server's, which names the machine in its body.
  { method: "POST", path: "/machines/:id/sessions", auth: scope("sessions:write"), handler: startSession },
  { method: "POST", path: "/agent-sessions", auth: scope("sessions:write"), handler: createAgentSession },
  { method: "GET", path: "/agent-sessions/:id", auth: scope("sessions:write"), handler: readAgentSession },
  { method: "POST", path: "/agent-sessions/:id/model", auth: scope("sessions:write"), handler: setAgentSessionModel },
  { method: "POST", path: "/agent-sessions/:id/turns", auth: scope("sessions:write"), handler: startTurn },
  { method: "GET", path: "/agent-sessions/:id/events", auth: scope("sessions:write"), handler: streamEvents },
  // The client's answer to an approval request (P5.2). The request id is in the body: an answer is one request, not a path.
  { method: "POST", path: "/agent-sessions/:id/approvals", auth: scope("sessions:write"), handler: answerApproval },
  { method: "POST", path: "/agent-sessions/:id/cancel", auth: scope("sessions:write"), handler: cancelAgentSession },
  { method: "POST", path: "/agent-sessions/:id/end", auth: scope("sessions:write"), handler: endAgentSession },
  { method: "GET", path: "/sandbox-providers", auth: scope("machines:read"), handler: listSandboxProviders },
  { method: "GET", path: "/agents", auth: scope("machines:read"), handler: listAgents },
  // Provider keys: :id is the provider name, and ?name= picks the key under it (default "default").
  { method: "GET", path: "/providers", auth: scope("providers:write"), handler: listProviders },
  { method: "POST", path: "/providers", auth: scope("providers:write"), handler: createProvider },
  { method: "DELETE", path: "/providers/:id", auth: scope("providers:write"), handler: deleteProvider },
  { method: "GET", path: "/subscriptions", auth: scope("providers:write"), handler: listSubscriptions },
  { method: "POST", path: "/subscriptions", auth: scope("providers:write"), handler: createSubscription },
  // Git connections (P2.5). :id on /connections/:id/sign-in is the connector name; a device sign-in is read at /connections/sign-ins/:id.
  { method: "GET", path: "/connectors", auth: scope("connections:write"), handler: listConnectors },
  { method: "GET", path: "/connections", auth: scope("connections:write"), handler: listConnections },
  { method: "POST", path: "/connections", auth: scope("connections:write"), handler: createConnection },
  { method: "DELETE", path: "/connections/:id", auth: scope("connections:write"), handler: deleteConnection },
  { method: "POST", path: "/connections/:id/sign-in", auth: scope("connections:write"), handler: startSignIn },
  { method: "GET", path: "/connections/sign-ins/:id", auth: scope("connections:write"), handler: readSignIn },
  // Operator routes (P6.3). They take OPERATOR_KEY, never a user's token. Restore is refused while a turn runs.
  { method: "POST", path: "/operator/backup", auth: OPERATOR, handler: backupUser },
  { method: "POST", path: "/operator/restore", auth: OPERATOR, handler: restoreBackup },
  // A websocket upgrade (P5.1): the terminal of one session on one machine. The Worker checks it; the user's object relays the pty.
  { method: "GET", path: "/agent-session/terminal", auth: scope("sessions:write"), handler: terminal },
];

export type Match = { route: Route; params: Record<string, string> } | "method-not-allowed" | null;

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

/** The route for a method and path. null: no such path (404). "method-not-allowed": the path exists under another method (405). */
export function matchRoute(method: string, pathname: string): Match {
  let pathExists = false;
  for (const route of routes) {
    const params = matchPath(route.path, pathname);
    if (!params) continue;
    pathExists = true;
    if (route.method === method) return { route, params };
  }
  return pathExists ? "method-not-allowed" : null;
}
