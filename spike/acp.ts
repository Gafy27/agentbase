// ACP v1 wire shapes for the P21.1 spike. Enum values are copied from the pinned schema (PIN below); nothing else is assumed.
import { z } from "zod";

/** Step 6 pin: the v1 schema the adapter and its tests use. Checked by hand against `schema/v1/schema.json` of the SDK. */
export const PIN = {
  sdk: "@agentclientprotocol/sdk@2.15.0",
  schemaPath: "schema/v1/schema.json",
  schemaSha256: "20733502ca057586f264ace225f4ce8145fbf2ad7eeef7634cdd09bc86223fd2",
} as const;

/** ProtocolVersion in schema v1 (integer; bumped only for breaking changes). */
export const PROTOCOL_VERSION = 1;

export const Method = z.enum(["initialize", "session/new", "session/prompt", "session/cancel", "session/update", "session/request_permission"]);
export const PermissionOptionKind = z.enum(["allow_once", "allow_always", "reject_once", "reject_always"]);
export const StopReason = z.enum(["end_turn", "max_tokens", "max_turn_requests", "refusal", "cancelled"]);
export const ToolCallStatus = z.enum(["pending", "in_progress", "completed", "failed"]);
export const ToolKind = z.enum(["read", "edit", "delete", "move", "search", "execute", "think", "fetch", "switch_mode", "other"]);
export const ContentType = z.enum(["text", "image", "audio", "resource_link", "resource"]);
export const PermissionOutcome = z.enum(["cancelled", "selected"]);

const Id = z.union([z.string(), z.number()]);
const RpcError = z.object({ code: z.number(), message: z.string(), data: z.unknown().optional() });

/** Any JSON-RPC 2.0 message on stdio. Order matters: a notification has no id, a response has no method. */
export const Incoming = z.union([
  z.object({ jsonrpc: z.literal("2.0"), id: Id, method: z.string(), params: z.unknown().optional() }),
  z.object({ jsonrpc: z.literal("2.0"), id: Id.nullable(), result: z.unknown().optional(), error: RpcError.optional() }),
  z.object({ jsonrpc: z.literal("2.0"), method: z.string(), params: z.unknown().optional() }),
]);
export type Incoming = z.infer<typeof Incoming>;

export const InitializeParams = z
  .object({
    protocolVersion: z.number().int(),
    clientCapabilities: z
      .object({
        fs: z.object({ readTextFile: z.boolean().optional(), writeTextFile: z.boolean().optional() }).passthrough().optional(),
        terminal: z.boolean().optional(),
      })
      .passthrough()
      .optional(),
    clientInfo: z.object({ name: z.string(), title: z.string().nullish(), version: z.string() }).passthrough().nullish(),
  })
  .passthrough();

export const NewSessionParams = z
  .object({ cwd: z.string().startsWith("/", "cwd must be absolute"), mcpServers: z.array(z.unknown()).default([]) })
  .passthrough();

export const PromptParams = z
  .object({ sessionId: z.string(), prompt: z.array(z.object({ type: ContentType }).passthrough()) })
  .passthrough();

export const PermissionResult = z.object({
  outcome: z.discriminatedUnion("outcome", [
    z.object({ outcome: z.literal(PermissionOutcome.enum.cancelled) }),
    z.object({ outcome: z.literal(PermissionOutcome.enum.selected), optionId: z.string() }),
  ]),
});

/** Permission options offered to the client: one per kind in the schema, so no option id is typed by hand. */
export const permissionOptions = () => PermissionOptionKind.options.map((kind) => ({ optionId: kind, name: kind.replace("_", " "), kind }));
export const isAllow = (optionId: string) => PermissionOptionKind.safeParse(optionId).data?.startsWith("allow") ?? false;
