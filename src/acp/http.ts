// The server's HTTP API as the core's AgentServer (design 4.4). The address and the owner token come from config.json. A failure the server
// names by its cause is turned into that cause's one text (src/acp/failures.ts); an unnamed one keeps the server's own message.

import { z } from "zod";
import { Cause, CauseReply } from "../agent/failures.ts";
import { Protocol } from "../config.ts";
import { StoredEvent } from "../agent/events.ts";
import { failure } from "./failures.ts";
import { RpcFailure, messageOf } from "./core/protocol.ts";
import { type AgentServer, type CreatedSession, type NewSession, StreamCut } from "./core/server.ts";

const BLANK_LINE = "\n\n";
const DATA_FIELD = "data:";

const ModelChoice = z.object({ id: z.string().min(1), name: z.string().min(1) });
const StartedTurn = z.object({ turn: z.string().min(1) });
const Created = z.object({ id: z.string().min(1), model: z.string().min(1), models: z.array(ModelChoice) }) satisfies z.ZodType<CreatedSession>;

export function httpAgentServer({ url, token, machine }: { url: string; token: string; machine: string }): AgentServer {
  const auth = { authorization: `Bearer ${token}` };
  const base = `${url}${Protocol.routes.sessions}`;
  const session = (id: string) => `${base}/${encodeURIComponent(id)}`;

  const reach = (call: Promise<Response>): Promise<Response> => call.catch(() => Promise.reject(failure(Cause.enum.server_down, machine)));
  const checked = async (res: Response): Promise<Response> => {
    if (res.ok) return res;
    if (res.status === Protocol.unauthorized) throw failure(Cause.enum.token_refused, machine);
    const problem = CauseReply.safeParse(await res.json().catch(() => null)).data;
    // The provider's own message is the detail of its cause; every other cause names the machine.
    if (problem?.cause) throw failure(problem.cause, problem.cause === Cause.enum.provider_down ? (problem.error ?? "") : machine, problem.agent);
    // The server refused an input it cannot run (a model its agent does not run): the client's request is what is invalid.
    if (res.status === Protocol.unprocessable && problem?.error) throw new RpcFailure(Protocol.rpc.invalidParams, problem.error);
    throw new RpcFailure(Protocol.rpc.internal, problem?.error ?? `agentbase answered HTTP ${res.status}`);
  };
  const post = (path: string, body: unknown): Promise<Response> =>
    reach(fetch(path, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify(body) })).then(checked);

  return {
    async createSession(created: NewSession): Promise<CreatedSession> {
      return Created.parse(await (await post(base, created)).json());
    },
    async getSession(id) {
      const res = await reach(fetch(session(id), { headers: auth })).then(checked);
      return Created.parse(await res.json());
    },
    async setModel(id, modelId) {
      await post(`${session(id)}/model`, { model: modelId });
    },
    async startTurn(id, text) {
      return StartedTurn.parse(await (await post(`${session(id)}/turns`, { text })).json()).turn;
    },
    async cancel(id) {
      await post(`${session(id)}/cancel`, {});
    },
    async answer(id, request, decision) {
      await post(`${session(id)}/approvals`, { request, decision });
    },
    async *events(id, after, turn) {
      const stream = new AbortController();
      try {
        // No connection is a cut, not server_down: the adapter reconnects, and says server_down only once it gives up.
        const res = await fetch(`${session(id)}/events?${new URLSearchParams({ after: String(after), ...(turn === undefined ? {} : { turn }) })}`, { headers: { ...auth, accept: "text/event-stream" }, signal: stream.signal })
          .catch((err: unknown) => Promise.reject(new StreamCut(messageOf(err))))
          .then(checked);
        if (!res.body) throw new RpcFailure(Protocol.rpc.internal, "agentbase sent no event stream");
        const decoder = new TextDecoder();
        let buffer = "";
        const reader = res.body.getReader();
        for (let next = await reader.read(); !next.done; next = await reader.read()) {
          buffer += decoder.decode(next.value, { stream: true });
          for (let end = buffer.indexOf(BLANK_LINE); end !== -1; end = buffer.indexOf(BLANK_LINE)) {
            const frame = buffer.slice(0, end);
            buffer = buffer.slice(end + BLANK_LINE.length);
            const data = frame
              .split("\n")
              .filter((line) => line.startsWith(DATA_FIELD))
              .map((line) => line.slice(DATA_FIELD.length).trim())
              .join("\n");
            if (data !== "") yield StoredEvent.parse(JSON.parse(data));
          }
        }
      } catch (err) {
        if (err instanceof RpcFailure || err instanceof StreamCut) throw err;
        // A body that breaks off (undici's "terminated") is the connection lost mid-stream; an event that does not parse is not.
        if (err instanceof TypeError) throw new StreamCut(messageOf(err));
        throw new RpcFailure(Protocol.rpc.internal, messageOf(err));
      } finally {
        stream.abort();
      }
    },
  };
}
