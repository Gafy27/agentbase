// The ACP wire shapes the adapter reads and writes (ACP v1, pinned in P21.1). Each enum is the one place its values are written; code
// reads them as `Enum.enum.name`, never as a typed string. Error codes come from config.ts.

import { isAbsolute } from "node:path";
import { z } from "zod";

/** Protocol versions this adapter implements. A client that asks for another one is answered with the profile's preferred version if it implements it, else the newest. */
const implemented: readonly number[] = [1];
export const negotiate = (requested: number, preferred?: number): number => {
  if (implemented.includes(requested)) return requested;
  return preferred !== undefined && implemented.includes(preferred) ? preferred : Math.max(...implemented);
};

export const Method = z.enum([
  "initialize",
  "session/new",
  "session/load",
  "session/prompt",
  "session/cancel",
  "session/set_model",
  "session/set_config_option",
  "session/update",
  "session/request_permission",
]);
/** The session config option that chooses the model. Its id and its category are the same value (ACP v1 config options). */
export const ModelConfig = z.enum(["model"]);
export { StopReason } from "../../agent/events.ts";
export const ContentType = z.enum(["text", "resource_link", "resource"]);
export const SessionUpdate = z.enum(["agent_message_chunk"]);

/** The two options a permission request offers (P21.4). Each id is also the option's kind. */
export const OptionId = z.enum(["allow_once", "reject_once"]);
const Outcome = z.enum(["selected", "cancelled"]);
/** The client's answer to a permission request: one of the offered options, or cancelled. Anything else is not an answer and is a deny. */
export const PermissionReply = z.object({
  outcome: z.discriminatedUnion("outcome", [
    z.object({ outcome: z.literal(Outcome.enum.cancelled) }),
    z.object({ outcome: z.literal(Outcome.enum.selected), optionId: OptionId }),
  ]),
});

/** A failure that is sent to the client as a JSON-RPC error with this code. */
export class RpcFailure extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

export const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export const InitializeParams = z.object({ protocolVersion: z.number().int() });
export const SessionRef = z.object({ sessionId: z.string().min(1) });
export const SetModelParams = SessionRef.extend({ modelId: z.string().min(1) });
export const SetConfigOptionParams = SessionRef.extend({ configId: z.string().min(1), value: z.string().min(1) });
/** The workspace a session starts or loads in: the client's folder and the MCP servers it names. */
const WorkspaceParams = z.object({
  cwd: z.string().refine(isAbsolute, "cwd must be an absolute path"),
  mcpServers: z.array(z.unknown()).default([]),
});
export const NewSessionParams = WorkspaceParams;
export const LoadSessionParams = SessionRef.extend(WorkspaceParams.shape);
export const ContentBlock = z.discriminatedUnion("type", [
  z.object({ type: z.literal(ContentType.enum.text), text: z.string() }),
  z.object({ type: z.literal(ContentType.enum.resource_link), uri: z.string(), name: z.string().optional() }),
  z.object({ type: z.literal(ContentType.enum.resource), resource: z.object({ uri: z.string(), text: z.string() }) }),
]);
export type ContentBlock = z.infer<typeof ContentBlock>;
export const PromptParams = SessionRef.extend({ prompt: z.array(ContentBlock) });
