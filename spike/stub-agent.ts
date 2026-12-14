// Stub ACP agent (P21.1 step 1). Newline-delimited JSON-RPC 2.0 on stdio. Logs every line in both directions to STUB_LOG.
// Run as the agent command in a client:  node <repo>/agentbase/spike/stub-agent.ts      (STUB_MODE selects the behaviour)
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { z } from "zod";
import { Incoming, InitializeParams, NewSessionParams, PermissionResult, PROTOCOL_VERSION, PromptParams, StopReason, ToolCallStatus, isAllow, permissionOptions } from "./acp.ts";

const env = z
  .object({
    STUB_MODE: z.enum(["message", "permission", "tool_failure", "rpc_error"]).default("message"),
    STUB_LOG: z.string().default(join(import.meta.dirname, "captures", "stub-agent.jsonl")),
  })
  .parse(process.env);

mkdirSync(dirname(env.STUB_LOG), { recursive: true });
const record = (dir: "in" | "out", raw: string, valid: boolean) =>
  appendFileSync(env.STUB_LOG, JSON.stringify({ at: new Date().toISOString(), dir, valid, raw }) + "\n");
record("in", JSON.stringify({ event: "start", cwd: process.cwd(), mode: env.STUB_MODE }), true);

const send = (msg: object) => {
  const line = JSON.stringify(msg);
  record("out", line, true);
  process.stdout.write(line + "\n");
};
const notify = (method: string, params: unknown) => send({ jsonrpc: "2.0", method, params });
const reply = (id: string | number, result: unknown) => send({ jsonrpc: "2.0", id, result });
const replyError = (id: string | number, code: number, message: string) => send({ jsonrpc: "2.0", id, error: { code, message } });

// Requests this agent sends to the client (session/request_permission) wait here for the client's response.
type Response = Extract<Incoming, { result?: unknown } | { error?: unknown }>;
const waiting = new Map<string | number, (msg: Response) => void>();
let nextId = 1;
const ask = (method: string, params: unknown) =>
  new Promise<Response>((resolve) => {
    const id = nextId++;
    waiting.set(id, resolve);
    send({ jsonrpc: "2.0", id, method, params });
  });

const cwds = new Map<string, string>();

class RpcFailure extends Error {
  code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

async function prompt(params: unknown): Promise<unknown> {
  const { sessionId } = PromptParams.parse(params);
  const cwd = cwds.get(sessionId);
  if (!cwd) throw new RpcFailure(-32602, `unknown session ${sessionId}`);
  const update = (u: object) => notify("session/update", { sessionId, update: u });
  update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `stub (${env.STUB_MODE}) cwd=${cwd}` } });

  if (env.STUB_MODE === "rpc_error") throw new RpcFailure(-32603, "stub: forced JSON-RPC error");
  const toolCallId = `stub-${randomUUID()}`;
  const title = "stub: run a command";
  if (env.STUB_MODE === "tool_failure") {
    update({ sessionUpdate: "tool_call", toolCallId, title, kind: "execute", status: ToolCallStatus.enum.pending });
    update({ sessionUpdate: "tool_call_update", toolCallId, status: ToolCallStatus.enum.failed, content: [{ type: "content", content: { type: "text", text: "exit 1" } }] });
  }
  if (env.STUB_MODE === "permission") {
    update({ sessionUpdate: "tool_call", toolCallId, title, kind: "execute", status: ToolCallStatus.enum.pending });
    const answer = await ask("session/request_permission", {
      sessionId,
      toolCall: { toolCallId, title, kind: "execute", status: ToolCallStatus.enum.pending },
      options: permissionOptions(),
    });
    const outcome = "result" in answer ? PermissionResult.safeParse(answer.result) : undefined;
    const allowed = outcome?.success && outcome.data.outcome.outcome === "selected" && isAllow(outcome.data.outcome.optionId);
    update({ sessionUpdate: "tool_call_update", toolCallId, status: allowed ? ToolCallStatus.enum.completed : ToolCallStatus.enum.failed });
  }
  return { stopReason: StopReason.enum.end_turn };
}

const handlers: Record<string, (params: unknown) => unknown | Promise<unknown>> = {
  initialize: (params) => {
    InitializeParams.parse(params);
    return {
      protocolVersion: PROTOCOL_VERSION,
      agentCapabilities: { loadSession: false, promptCapabilities: { image: false, audio: false, embeddedContext: false } },
      authMethods: [],
      agentInfo: { name: "stub-agent", version: "0.0.0" },
    };
  },
  "session/new": (params) => {
    const { cwd } = NewSessionParams.parse(params);
    const sessionId = randomUUID();
    cwds.set(sessionId, cwd);
    return { sessionId };
  },
  "session/prompt": prompt,
};

async function onRequest(id: string | number, method: string, params: unknown) {
  const handler = handlers[method];
  if (!handler) return replyError(id, -32601, `method not found: ${method}`);
  try {
    reply(id, await handler(params));
  } catch (err) {
    if (err instanceof RpcFailure) return replyError(id, err.code, err.message);
    const message = err instanceof z.ZodError ? err.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") : String(err);
    replyError(id, -32602, message);
  }
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let json: unknown;
  try {
    json = JSON.parse(line);
  } catch {
    return record("in", line, false);
  }
  const parsed = Incoming.safeParse(json);
  record("in", line, parsed.success);
  if (!parsed.success) return;
  const msg = parsed.data;
  if (!("method" in msg)) {
    waiting.get(msg.id ?? -1)?.(msg as Response);
    waiting.delete(msg.id ?? -1);
  } else if ("id" in msg && msg.id !== null) {
    void onRequest(msg.id, msg.method, msg.params);
  }
  // Notifications (session/cancel and anything else) are logged above and need no answer.
});
rl.on("close", () => process.exit(0));
