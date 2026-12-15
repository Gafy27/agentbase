// Every value the webview reads from the API, from a file or from the shell, is checked here with zod before the app uses it. Only the
// fields the app shows are named; the API may send more, which is ignored.

import { z } from "zod";
import { MACHINE_PROVIDERS, SANDBOX_PROVIDERS } from "./constants.ts";

/** GET /machines (src/storage/entities.ts machineView): a machine's state is ready or suspended, its kind sandbox or device. */
export const Machine = z.object({
  name: z.string().min(1),
  provider: z.enum(MACHINE_PROVIDERS),
  cpu: z.number().nullish(),
  memory_gib: z.number().nullish(),
  state: z.enum(["ready", "suspended"]),
  kind: z.enum(["sandbox", "device"]),
});
export type Machine = z.infer<typeof Machine>;
export const Machines = z.array(Machine);

/** POST /machines for a device: the machine and the token the daemon presents, shown once. */
export const DeviceMade = Machine.extend({ token: z.string().min(1) });

/** GET /machines/:id/sessions. */
export const AgentSession = z.object({ id: z.string(), agent: z.string(), repo: z.string().nullish(), created_at: z.string() });
export type AgentSession = z.infer<typeof AgentSession>;
export const AgentSessions = z.array(AgentSession);

/** GET /providers: a sandbox provider's key is listed by its name, never its value. */
export const ProviderConnection = z.object({ provider: z.enum(SANDBOX_PROVIDERS), name: z.string(), updated_at: z.string() });
export type ProviderConnection = z.infer<typeof ProviderConnection>;
export const ProviderConnections = z.array(ProviderConnection);

/** POST /subscriptions: the login's provider and when it is expected to last. */
export const SubscriptionSaved = z.object({ provider: z.string(), expires_at: z.string() });

/** GET /connectors: the connector names and whether each takes a key (secret) or an address with fields (upstream). */
export const Connector = z.object({
  name: z.string(),
  connect: z.enum(["secret", "upstream"]),
  fields: z.array(z.object({ name: z.string(), label: z.string(), secret: z.boolean().default(false) })).optional(),
});
export type Connector = z.infer<typeof Connector>;
export const Connectors = z.array(Connector);

/** GET /connections: a saved connection, with the account it signs in as and whether it still works. */
export const Connection = z.object({
  id: z.string(),
  connector: z.string(),
  account: z.string().nullish(),
  access: z.string().nullish(),
  broken: z.string().nullish(),
});
export type Connection = z.infer<typeof Connection>;
export const Connections = z.array(Connection);

/** POST /connections: the saved connection. */
export const ConnectionSaved = z.object({ id: z.string(), connector: z.string(), account: z.string().nullish(), host: z.string().nullish() });

/** POST /agent-sessions: the session id. */
export const SessionStarted = z.object({ id: z.string() });
/** POST /agent-sessions/:id/turns: the turn's id and state. */
export const TurnStarted = z.object({ turn: z.string(), state: z.string() });

/**
 * One stored event on the session's stream (the SSE `data` line). Mirrors src/agent/events.ts, which the server writes; the webview cannot
 * import that file. Only the kinds and fields the chat view reads are named here.
 */
export const AgentEvent = z.discriminatedUnion("kind", [
  z.object({ id: z.number(), kind: z.literal("status"), status: z.string() }),
  z.object({ id: z.number(), kind: z.literal("text"), text: z.string() }),
  z.object({ id: z.number(), kind: z.literal("thinking"), text: z.string() }),
  z.object({ id: z.number(), kind: z.literal("tool_start"), tool_id: z.string(), name: z.string(), tool_kind: z.string() }),
  z.object({ id: z.number(), kind: z.literal("tool_end"), tool_id: z.string(), status: z.string(), output: z.string() }),
  z.object({ id: z.number(), kind: z.literal("plan"), entries: z.array(z.object({ content: z.string(), status: z.string() })) }),
  z.object({ id: z.number(), kind: z.literal("approval_request"), request: z.string(), tool: z.string(), tool_kind: z.string() }),
  z.object({ id: z.number(), kind: z.literal("turn_end"), reason: z.string() }),
  z.object({ id: z.number(), kind: z.literal("error"), code: z.string(), message: z.string() }),
]);
export type AgentEvent = z.infer<typeof AgentEvent>;

/** The `api_call` reply from the shell: the status, and the JSON body (null when there is none). */
export const ApiReply = z.object({ status: z.number().int(), body: z.unknown() });
export type ApiReply = z.infer<typeof ApiReply>;

/** The `connection_info` reply: where the API is, the config file it came from, and whether a token was found. The token is not here. */
export const ConnectionInfo = z.object({ url: z.string().min(1), configPath: z.string().min(1), tokenFound: z.boolean() });

/** The shell's `api-stream` event: one chunk of a session stream, as bytes. */
export const StreamChunk = z.object({ streamId: z.string(), chunk: z.array(z.number().int().min(0).max(255)) });
/** The shell's `api-stream-end` event. */
export const StreamEnd = z.object({ streamId: z.string(), status: z.number().nullable(), error: z.string().nullable() });

/** The shell's `pty-data` and `pty-exit` events. */
export const PtyData = z.object({ id: z.number().int(), data: z.array(z.number().int().min(0).max(255)) });
export const PtyExit = z.object({ id: z.number().int(), code: z.number().nullable() });

/** The shell's `select-machine` event: the tray menu picked this machine. */
export const SelectMachine = z.string().min(1);

/** The desktop.json file: where the agentbase source tree is, for the ADE terminals. */
export const DesktopSettings = z.object({ agentbaseRepo: z.string().min(1) });
