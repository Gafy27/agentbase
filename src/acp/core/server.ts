// The server's agent-session API as the core sees it (design 4.4): the interface a transport implements. The core never sees HTTP;
// src/acp/http.ts is the one implementation. The events are the server's own (src/agent/events.ts), so they are not defined here.

import type { StoredEvent } from "../../agent/events.ts";
import type { Decision, PermissionMode } from "../../agent/approvals.ts";

/** What a new server session starts from: its machine, its permission policy, and the pushed commit it is made from. */
export interface NewSession {
  machine: string;
  policy: PermissionMode;
  repo: string;
  base_sha: string;
  subdir: string;
}

export interface AgentServer {
  createSession(session: NewSession): Promise<{ id: string }>;
  startTurn(id: string, text: string): Promise<void>;
  events(id: string, after: number): AsyncIterable<StoredEvent>;
  cancel(id: string): Promise<void>;
  /** The client's decision on a tool call the hook holds (P21.4). */
  answer(id: string, request: string, decision: Decision): Promise<void>;
}
