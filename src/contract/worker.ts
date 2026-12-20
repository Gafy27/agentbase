// The routes the Worker does not serve yet. Each answers 404 with NOT_AVAILABLE there (cloud/src/routes.ts). The local host serves all of them,
// and its own tests cover them. Removing one from this list is the change that brings it to the Worker: the scenario then has to exercise
// it on both hosts (test/contract/scenario.ts).

import type { Key } from "./routes.ts";

/** The routes the Worker does not serve. */
export const NOT_ON_WORKER: readonly Key[] = [
  // Service ADEs: installed and paired from the desktop app (child processes, relays).
  "GET /ades",
  "POST /machines/:id/install-ade",
  "POST /machines/:id/pair-ade",
  // Tools: Composio toolkits (the Worker has no Composio key path yet).
  "GET /tools",
  "GET /tools/catalog",
  "GET /tools/connected",
  "POST /tools/:id/enable",
  "DELETE /tools/:id",
  "POST /tools/:id/connect",
  // Sessions and turns: the local agent runs (Q3 in the handoff decides how the Worker serves them).
  "POST /agent-session",
  "POST /agent-session/ssh",
  "POST /agent-session/end",
  "POST /agent-sessions",
  "GET /agent-sessions/:id",
  "POST /agent-sessions/:id/model",
  "POST /agent-sessions/:id/turns",
  "GET /agent-sessions/:id/events",
  "POST /agent-sessions/:id/approvals",
  "POST /agent-sessions/:id/cancel",
  "POST /agent-sessions/:id/end",
  "GET /machines/:id/sessions",
  "POST /machines/:id/check",
  // Devices: a computer that runs the daemon (a device hub, not a Worker).
  "POST /device/poll",
  "POST /device/result",
  // Repositories a forge connection can see: the Worker lists them once the forge's list is ported.
  "GET /git/repos",
];

