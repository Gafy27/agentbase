// The ACP methods the adapter answers (design 4.1, 4.2, 6, 7). Each call becomes calls on the server through AgentServer. The core never
// reads the client's name, never calls fs/* or terminal/*, and never imports a profile.

import { isAbsolute, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { Protocol } from "../../config.ts";
import { redact } from "../../credentials/secret-scan.ts";
import type { Handler } from "./rpc.ts";
import { Cause } from "../../agent/failures.ts";
import { failure } from "../failures.ts";
import { ContentBlock, ContentType, InitializeParams, LoadSessionParams, Method, messageOf, ModelConfig, NewSessionParams, negotiate, OptionId, PermissionReply, PromptParams, RpcFailure, SessionRef, SessionUpdate, SetConfigOptionParams, SetModelParams, StopReason, type StopReason as Reason } from "./protocol.ts";
import { repoRootOf, resolveProject } from "./project.ts";
import { EventKind, type StoredEvent } from "../../agent/events.ts";
import { Decision, PermissionMode } from "../../agent/approvals.ts";
import { type AgentServer, type ModelChoice, type Reconnect, StreamCut } from "./server.ts";

export const AGENT_NAME = "agentbase";

export interface AdapterOptions {
  server: AgentServer;
  /** How a cut event stream is reconnected (config.timeouts.streamReconnect*). */
  reconnect: Reconnect;
  machine: string;
  policy: PermissionMode;
  /** The profile's protocol version to answer when the client asks for one this adapter does not implement (P21.5). */
  preferredVersion?: number;
  /** The profile's rewrite of the client's cwd before the project is resolved (P21.5). Identity when no profile says otherwise. */
  normalizeCwd?: (cwd: string) => string;
  /** A repository to use when the client's cwd is not inside one (`agentbase acp --cwd`). A cwd inside a repository always wins. */
  fallbackCwd?: string;
  version: string;
  log: (line: string) => void;
  notify: (method: string, params: unknown) => void;
  /** A request to the client that waits for its reply (src/acp/core/rpc.ts). Rejects when the client has gone. */
  request: (method: string, params: unknown) => Promise<unknown>;
}

type ApprovalEvent = Extract<StoredEvent, { kind: typeof EventKind.enum.approval_request }>;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Allowed only by the option the client selected to allow once. A cancel, the reject option, or any other reply is a deny (P21.4). */
const decisionOf = (value: unknown): Decision => {
  const reply = PermissionReply.safeParse(value);
  return reply.success && "optionId" in reply.data.outcome && reply.data.outcome.optionId === OptionId.enum.allow_once ? Decision.enum.allow : Decision.enum.deny;
};

/** An error event the server stored. A code that names a cause is that cause's one text (P21.5); any other error keeps its message. */
const errorOf = (event: Extract<StoredEvent, { kind: typeof EventKind.enum.error }>, machine: string): RpcFailure => {
  const cause = Cause.safeParse(event.code);
  return cause.success ? failure(cause.data, machine) : new RpcFailure(Protocol.rpc.internal, event.message);
};

/** Per session: the project root (for relative links), the last event read, whether the client has cancelled the turn, and the models the server lists with the model it chose. */
interface Live {
  root: string;
  lastEventId: number;
  cancelled: boolean;
  model: string;
  models: ModelChoice[];
}

/** The model as a session config option: a select over the models the server lists, with the one the next turn runs as current. */
const modelOption = (session: Live) => ({
  id: ModelConfig.enum.model,
  name: "Model",
  category: ModelConfig.enum.model,
  type: "select",
  currentValue: session.model,
  options: session.models.map(({ id: value, name }) => ({ value, name })),
});

/** A file link under the project root, as a path relative to it. Any other link stays as it was written. */
const inProject = (uri: string, root: string): string | undefined => {
  let path: string;
  try {
    path = fileURLToPath(uri);
  } catch {
    return undefined;
  }
  const rel = relative(root, path);
  return rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel) ? undefined : rel;
};

const block = (content: ContentBlock, root: string): string => {
  switch (content.type) {
    case ContentType.enum.text:
      return content.text;
    case ContentType.enum.resource_link: {
      const rel = inProject(content.uri, root);
      return rel === undefined ? content.uri : `@${rel}`;
    }
    case ContentType.enum.resource:
      return `<context uri="${content.resource.uri}">\n${redact(content.resource.text)}\n</context>`;
  }
};

export function createAdapter(opts: AdapterOptions) {
  const { server, reconnect, machine, policy, preferredVersion, normalizeCwd = (cwd: string) => cwd, fallbackCwd, version, log, notify, request } = opts;
  const sessions = new Map<string, Live>();

  const live = (sessionId: string): Live => {
    const session = sessions.get(sessionId);
    if (!session) throw new RpcFailure(Protocol.rpc.invalidParams, `unknown session ${sessionId}`);
    return session;
  };
  const say = (sessionId: string, text: string) =>
    notify(Method.enum["session/update"], {
      sessionId,
      update: { sessionUpdate: SessionUpdate.enum.agent_message_chunk, content: { type: ContentType.enum.text, text } },
    });

  /**
   * The session's events after the last one read, reconnecting from there when the stream is cut, as when the server restarts: the server
   * stored every event, so a reconnect has no gap and no repeat. Each event read resets the count; a server still unreachable after
   * `reconnect.attempts` cuts in a row is server_down. A cancelled session is not reconnected. With `turn`, only that turn's events.
   */
  async function* follow(sessionId: string, session: Live, turn?: string): AsyncGenerator<StoredEvent> {
    let cuts = 0;
    let wait = reconnect.firstMs;
    for (;;) {
      try {
        for await (const event of server.events(sessionId, session.lastEventId, turn)) {
          cuts = 0;
          wait = reconnect.firstMs;
          session.lastEventId = event.id;
          yield event;
        }
        return;
      } catch (err) {
        if (!(err instanceof StreamCut) || session.cancelled) throw err;
        cuts += 1;
        if (cuts > reconnect.attempts) throw failure(Cause.enum.server_down, machine);
        log(`events of ${sessionId}: ${messageOf(err)}; reconnecting after event ${session.lastEventId}`);
        await sleep(wait);
        wait = Math.min(reconnect.maxMs, wait * reconnect.growth);
      }
    }
  }

  const initialize: Handler = (params) => {
    const { protocolVersion } = InitializeParams.parse(params);
    return {
      protocolVersion: negotiate(protocolVersion, preferredVersion),
      agentCapabilities: { loadSession: true, promptCapabilities: { image: false, audio: false, embeddedContext: true } },
      authMethods: [],
      agentInfo: { name: AGENT_NAME, title: `${AGENT_NAME} · ${machine}`, version },
    };
  };

  /** The project a client's folder names: its repository, or the pinned one when the folder is in none (`--cwd`). */
  const projectFor = async (cwd: string) => {
    const wanted = normalizeCwd(cwd);
    return resolveProject(fallbackCwd !== undefined && (await repoRootOf(wanted)) === undefined ? fallbackCwd : wanted);
  };

  /** The model part of a session's answer: the ACP models field and the config option, both from the server's list. */
  const modelState = (session: Live) => ({
    models: {
      currentModelId: session.model,
      availableModels: session.models.map(({ id: modelId, name }) => ({ modelId, name })),
    },
    configOptions: [modelOption(session)],
  });

  const newSession: Handler = async (params) => {
    const { cwd, mcpServers } = NewSessionParams.parse(params);
    const project = await projectFor(cwd);
    const created = await server.createSession({
      machine,
      policy,
      subdir: project.subdir,
      ...project.source,
      ...(project.patch === undefined ? {} : { patch: project.patch }),
    });
    const session: Live = { root: project.root, lastEventId: 0, cancelled: false, model: created.model, models: created.models };
    sessions.set(created.id, session);
    for (const notice of project.notices) say(created.id, notice);
    if (mcpServers.length > 0) {
      say(created.id, `Did not start ${mcpServers.length} MCP server(s) from the client: agentbase runs them in the sandbox, not on this computer.`);
    }
    return { sessionId: created.id, ...modelState(session) };
  };

  /**
   * ACP session/load: reattaches the client to a session the server holds, and replays its stored text before the answer, as ACP asks. A
   * turn still running ends the replay when it ends, so a load of a busy session waits for that turn.
   */
  const loadSession: Handler = async (params) => {
    const { sessionId, cwd } = LoadSessionParams.parse(params);
    const project = await projectFor(cwd);
    const held = await server.getSession(sessionId);
    const session: Live = { root: project.root, lastEventId: 0, cancelled: false, model: held.model, models: held.models };
    sessions.set(sessionId, session);
    for await (const event of follow(sessionId, session)) {
      if (event.kind === EventKind.enum.text) say(sessionId, event.text);
    }
    return { sessionId, ...modelState(session) };
  };

  /** Chooses the model the session's next turn runs. The server checks the id against the session's agent; a running turn keeps its model. */
  const chooseModel = async (sessionId: string, modelId: string): Promise<Live> => {
    const session = live(sessionId);
    await server.setModel(sessionId, modelId);
    session.model = modelId;
    return session;
  };

  const setModel: Handler = async (params) => {
    const { sessionId, modelId } = SetModelParams.parse(params);
    await chooseModel(sessionId, modelId);
    return {};
  };

  /** A session config option set by the client. The model is the only option the adapter offers; any other id is refused. Answers with every option, as ACP asks. */
  const setConfigOption: Handler = async (params) => {
    const { sessionId, configId, value } = SetConfigOptionParams.parse(params);
    if (configId !== ModelConfig.enum.model) throw new RpcFailure(Protocol.rpc.invalidParams, `unknown config option ${configId}`);
    const session = await chooseModel(sessionId, value);
    return { configOptions: [modelOption(session)] };
  };

  /**
   * Asks the client about one tool call the hook holds (P21.4), then sends the decision to the server, which releases the hook. It runs
   * alongside the turn, so the turn does not wait on the person at the client, and a cancelled turn does not wait on a client that never
   * answers. An answer that comes after the hook has given up is refused by the server and logged.
   */
  const approve = async (sessionId: string, event: ApprovalEvent) => {
    const decision = await request(Method.enum["session/request_permission"], {
      sessionId,
      toolCall: { toolCallId: event.request, title: event.tool, kind: event.tool_kind, rawInput: event.input },
      options: [
        { optionId: OptionId.enum.allow_once, name: "Allow once", kind: OptionId.enum.allow_once },
        { optionId: OptionId.enum.reject_once, name: "Reject", kind: OptionId.enum.reject_once },
      ],
    }).then(decisionOf, () => Decision.enum.deny);
    await server.answer(sessionId, event.request, decision).catch((err: unknown) => log(`approval: ${messageOf(err)}`));
  };

  const prompt: Handler = async (params) => {
    const { sessionId, prompt: blocks } = PromptParams.parse(params);
    const session = live(sessionId);
    session.cancelled = false;
    const turn = await server.startTurn(sessionId, blocks.map((b) => block(b, session.root)).join("\n\n"));

    let reason: Reason | undefined;
    try {
      // Only this turn's events: an earlier turn whose stream was cut has its own end, which is not this prompt's.
      for await (const event of follow(sessionId, session, turn)) {
        if (event.kind === EventKind.enum.text) say(sessionId, event.text);
        else if (event.kind === EventKind.enum.approval_request) void approve(sessionId, event);
        else if (event.kind === EventKind.enum.error) throw errorOf(event, machine);
        else if (event.kind === EventKind.enum.turn_end) {
          reason = event.reason;
          break;
        }
      }
    } catch (err) {
      // After a cancel, whatever the stream does is answered as cancelled, never as an error.
      if (!session.cancelled) throw new RpcFailure(Protocol.rpc.internal, messageOf(err));
    }
    if (session.cancelled) return { stopReason: StopReason.enum.cancelled };
    if (reason === undefined) throw new RpcFailure(Protocol.rpc.internal, "the turn ended without a result");
    return { stopReason: reason };
  };

  const cancel: Handler = async (params) => {
    const { sessionId } = SessionRef.parse(params);
    const session = sessions.get(sessionId);
    if (!session) return;
    session.cancelled = true;
    await server.cancel(sessionId).catch((err: unknown) => log(`cancel: ${messageOf(err)}`));
  };

  return {
    handlers: new Map<string, Handler>([
      [Method.enum.initialize, initialize],
      [Method.enum["session/new"], newSession],
      [Method.enum["session/load"], loadSession],
      [Method.enum["session/prompt"], prompt],
      [Method.enum["session/cancel"], cancel],
      [Method.enum["session/set_model"], setModel],
      [Method.enum["session/set_config_option"], setConfigOption],
    ]),
  };
}
