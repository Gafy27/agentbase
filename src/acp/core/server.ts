// The server's agent-session API as the core sees it (design 4.4): the interface a transport implements. The core never sees HTTP;
// src/acp/http.ts is the one implementation. The events are the server's own (src/agent/events.ts), so they are not defined here.

import type { StoredEvent } from "../../agent/events.ts";
import type { Decision, PermissionMode } from "../../agent/approvals.ts";

/**
 * What a new server session starts from: its machine, its permission policy, and where its project comes from (src/acp/core/project.ts).
 * With none of the three, the session starts with an empty workspace.
 */
export type NewSession = { machine: string; policy: PermissionMode; subdir: string; patch?: string } & (
  | { repo: string }
  | { bundle: string; base_sha: string }
  | Record<never, never>
);

/** A model the session's agent runs: the id to choose it by, and the name a client shows. */
export interface ModelChoice {
  id: string;
  name: string;
}

/** A new server session: its id, the model its first turn runs, and every model its agent runs (from the agent's own configuration). */
export interface CreatedSession {
  id: string;
  model: string;
  models: ModelChoice[];
}

/**
 * The event stream's connection was lost, or could not be made, before the server ended the stream: the server went away (a restart), not a
 * refusal. The events are stored on the server, so the adapter reconnects after the last one it read.
 */
export class StreamCut extends Error {}

/** How the adapter reconnects a cut stream (config.timeouts.streamReconnect*). */
export interface Reconnect {
  firstMs: number;
  maxMs: number;
  growth: number;
  attempts: number;
}

export interface AgentServer {
  createSession(session: NewSession): Promise<CreatedSession>;
  /** A session the server holds: its model and the models its agent runs. Refused for an unknown or an ended session (ACP session/load). */
  getSession(id: string): Promise<CreatedSession>;
  /** Chooses the model the session's next turn runs. The server refuses an id its agent does not run; a running turn keeps its model. */
  setModel(id: string, modelId: string): Promise<void>;
  /** Starts one turn of the session, and answers its id. */
  startTurn(id: string, text: string): Promise<string>;
  /**
   * The session's events after `after`, until no turn of it runs; with `turn`, only that turn's, until it ends. A lost connection is a
   * StreamCut; a refusal is an RpcFailure.
   */
  events(id: string, after: number, turn?: string): AsyncIterable<StoredEvent>;
  cancel(id: string): Promise<void>;
  /** The client's decision on a tool call the hook holds (P21.4). */
  answer(id: string, request: string, decision: Decision): Promise<void>;
}
