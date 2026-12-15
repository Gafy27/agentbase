// The ACP methods the adapter answers (design 4.1, 4.2, 6, 7). Each call becomes calls on the server through AgentServer. The core never
// reads the client's name, never calls fs/* or terminal/*, and never imports a profile.

import { isAbsolute, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { Protocol } from "../../config.ts";
import { redact } from "../../credentials/secret-scan.ts";
import type { Handler } from "./rpc.ts";
import { Cause } from "../../agent/failures.ts";
import { failure } from "../failures.ts";
import { ContentBlock, ContentType, InitializeParams, Method, messageOf, NewSessionParams, negotiate, OptionId, PermissionReply, PromptParams, RpcFailure, SessionRef, SessionUpdate, SetModelParams, StopReason, ToolCallStatus, ToolContentType, type StopReason as Reason } from "./protocol.ts";
import { repoRootOf, resolveProject } from "./project.ts";
import { EventKind, type StoredEvent } from "../../agent/events.ts";
import { Decision, PermissionMode } from "../../agent/approvals.ts";
import type { AgentServer } from "./server.ts";

export const AGENT_NAME = "agentbase";

export interface AdapterOptions {
  server: AgentServer;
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

/** Per session: the project root (for relative links), the last event read, and whether the client has cancelled the turn. */
interface Live {
  root: string;
  lastEventId: number;
  cancelled: boolean;
}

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
  const { server, machine, policy, preferredVersion, normalizeCwd = (cwd: string) => cwd, fallbackCwd, version, log, notify, request } = opts;
  const sessions = new Map<string, Live>();

  const live = (sessionId: string): Live => {
    const session = sessions.get(sessionId);
    if (!session) throw new RpcFailure(Protocol.rpc.invalidParams, `unknown session ${sessionId}`);
    return session;
  };
  const update = (sessionId: string, body: Record<string, unknown>) => notify(Method.enum["session/update"], { sessionId, update: body });
  const say = (sessionId: string, text: string, kind: typeof SessionUpdate.enum.agent_message_chunk | typeof SessionUpdate.enum.agent_thought_chunk = SessionUpdate.enum.agent_message_chunk) =>
    update(sessionId, { sessionUpdate: kind, content: { type: ContentType.enum.text, text } });

  /** Forwards the events that show the agent's work (its reasoning, tool calls and plan) as ACP updates. Returns false for any other kind. */
  const show = (sessionId: string, event: StoredEvent): boolean => {
    switch (event.kind) {
      case EventKind.enum.thinking:
        say(sessionId, event.text, SessionUpdate.enum.agent_thought_chunk);
        return true;
      case EventKind.enum.tool_start:
        update(sessionId, {
          sessionUpdate: SessionUpdate.enum.tool_call,
          toolCallId: event.tool_id,
          title: event.name,
          kind: event.tool_kind,
          status: ToolCallStatus.enum.in_progress,
          rawInput: event.input,
          ...(event.diff === undefined ? {} : { content: [{ type: ToolContentType.enum.diff, ...event.diff }] }),
        });
        return true;
      case EventKind.enum.tool_end:
        update(sessionId, {
          sessionUpdate: SessionUpdate.enum.tool_call_update,
          toolCallId: event.tool_id,
          status: event.status,
          content: event.output === "" ? [] : [{ type: ToolContentType.enum.content, content: { type: ContentType.enum.text, text: redact(event.output) } }],
        });
        return true;
      case EventKind.enum.plan:
        update(sessionId, { sessionUpdate: SessionUpdate.enum.plan, entries: event.entries.map((e) => ({ content: e.content, status: e.status, priority: "medium" })) });
        return true;
      default:
        return false;
    }
  };

  const initialize: Handler = (params) => {
    const { protocolVersion } = InitializeParams.parse(params);
    return {
      protocolVersion: negotiate(protocolVersion, preferredVersion),
      agentCapabilities: { loadSession: false, promptCapabilities: { image: false, audio: false, embeddedContext: true } },
      authMethods: [],
      agentInfo: { name: AGENT_NAME, title: `${AGENT_NAME} · ${machine}`, version },
    };
  };

  const newSession: Handler = async (params) => {
    const { cwd, mcpServers } = NewSessionParams.parse(params);
    const wanted = normalizeCwd(cwd);
    const project = await resolveProject(fallbackCwd !== undefined && (await repoRootOf(wanted)) === undefined ? fallbackCwd : wanted);
    const created = await server.createSession({
      machine,
      policy,
      subdir: project.subdir,
      ...project.source,
      ...(project.patch === undefined ? {} : { patch: project.patch }),
    });
    sessions.set(created.id, { root: project.root, lastEventId: 0, cancelled: false });
    for (const notice of project.notices) say(created.id, notice);
    if (mcpServers.length > 0) {
      say(created.id, `Did not start ${mcpServers.length} MCP server(s) from the client: agentbase runs them in the sandbox, not on this computer.`);
    }
    return {
      sessionId: created.id,
      models: {
        currentModelId: created.model,
        availableModels: created.models.map(({ id: modelId, name }) => ({ modelId, name })),
      },
    };
  };

  /** Chooses the model the session's next turn runs. The server checks the id against the session's agent; a running turn keeps its model. */
  const setModel: Handler = async (params) => {
    const { sessionId, modelId } = SetModelParams.parse(params);
    live(sessionId);
    await server.setModel(sessionId, modelId);
    return {};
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
    await server.startTurn(sessionId, blocks.map((b) => block(b, session.root)).join("\n\n"));

    let reason: Reason | undefined;
    try {
      for await (const event of server.events(sessionId, session.lastEventId)) {
        session.lastEventId = event.id;
        if (event.kind === EventKind.enum.text) say(sessionId, event.text);
        else if (show(sessionId, event)) continue;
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
      [Method.enum["session/prompt"], prompt],
      [Method.enum["session/cancel"], cancel],
      [Method.enum["session/set_model"], setModel],
    ]),
  };
}
