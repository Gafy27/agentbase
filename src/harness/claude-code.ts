// Claude Code adapter (P3.2 D1-D3, D5, D6). Everything the spec says goes in on the command line, so nothing is written
// to disk and nothing can land in the agent's working directory (L1). Normal print mode, not bare mode (D2).

import { z } from "zod";
import { quote } from "../sandbox/adapter.ts";
import type { HarnessAdapter, HarnessLine } from "../worker/ports.ts";
import { parser } from "./parser.ts";
import { harnessHome, instructionText, type HarnessSpec } from "./spec.ts";

/** Q11, proposed option A: edits are allowed; whatever else would prompt is denied, since nobody is there to answer. */
const BASELINE_MODE = "acceptEdits";

/** Spec tool names are lowercase (`bash`); Claude Code's are capitalized (`Bash`), except MCP tools. */
const toolName = (tool: string) => (tool.startsWith("mcp__") ? tool : tool[0]!.toUpperCase() + tool.slice(1));
const rules = (list: HarnessSpec["permissions"]["allow"]) => list.map((r) => `${toolName(r.tool)}${r.match ? `(${r.match})` : ""}`);

/** Keeps the blocks of a content list that match `block`; any other kind is dropped, so it cannot fail the whole line. */
const Blocks = <T extends z.ZodType>(block: T) =>
  z.array(z.unknown()).transform((list) => list.flatMap((b) => {
    const parsed = block.safeParse(b);
    return parsed.success ? [parsed.data as z.output<T>] : [];
  }));

const ToolUse = z.object({ type: z.literal("tool_use"), id: z.string(), name: z.string(), input: z.record(z.string(), z.unknown()) });
/** `content` is a string or a list of blocks; the output is their text, one block a line. */
const ToolResult = z.object({
  type: z.literal("tool_result"),
  tool_use_id: z.string(),
  content: z.union([z.string(), z.array(z.object({ text: z.string().optional() }))]).default(""),
  is_error: z.boolean().default(false),
}).transform((b) => ({
  id: b.tool_use_id,
  output: typeof b.content === "string" ? b.content : b.content.map((c) => c.text ?? "").join("\n"),
  is_error: b.is_error,
}));
/** P17.3 D2 (B-120): one assistant line is one model call, and its usage is that call's context. The result line's usage is summed over the turn, so it is not used. */
const CallContext = z.object({
  type: z.literal("assistant"),
  message: z.object({ usage: z.object({
    input_tokens: z.number().int(), cache_read_input_tokens: z.number().int().default(0), cache_creation_input_tokens: z.number().int().default(0),
  }) }),
}).transform(({ message: { usage: u } }) => u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens);

const Denial = z.object({ tool_name: z.string(), tool_input: z.record(z.string(), z.unknown()).default({}) })
  .transform((d) => ({ name: d.tool_name, input: d.tool_input }));

const Line = z.discriminatedUnion("type", [
  z.object({ type: z.literal("system"), subtype: z.literal("init"), session_id: z.string() }),
  z.object({ type: z.literal("stream_event"), event: z.object({ type: z.literal("content_block_delta"), delta: z.object({ type: z.literal("text_delta"), text: z.string() }) }) }),
  z.object({ type: z.literal("assistant"), parent_tool_use_id: z.string().nullish(), message: z.object({ content: Blocks(ToolUse) }) }),
  z.object({ type: z.literal("user"), message: z.object({ content: Blocks(ToolResult) }) }),
  z.object({ type: z.literal("result"), subtype: z.string(), is_error: z.boolean(), result: z.string().optional(), permission_denials: Blocks(Denial).default([]) }),
]);

/** Text deltas are the message events; the whole text blocks that follow them are dropped (they would repeat it). One tool block per line. */
function toLine(line: z.infer<typeof Line>): HarnessLine | null {
  switch (line.type) {
    case "system": return { kind: "turn_started", payload: {}, harness_session_id: line.session_id };
    case "stream_event": return { kind: "message", payload: { delta: line.event.delta.text } };
    case "assistant": {
      const [call] = line.message.content;
      return call ? { kind: "tool_call", payload: { id: call.id, name: call.name, input: call.input, parent_id: line.parent_tool_use_id } } : null;
    }
    case "user": {
      const [result] = line.message.content;
      return result ? { kind: "tool_result", payload: result } : null;
    }
    case "result": return line.is_error
      ? { kind: "turn_failed", payload: { reason: line.result ?? line.subtype } }
      : { kind: "turn_completed", payload: { denied: line.permission_denials } };
  }
}

export const claudeCode: HarnessAdapter = {
  command(spec, launch) {
    const mcpServers = Object.fromEntries(spec.mcp_servers.map(({ name, url, headers }) => [name, { type: "http", url, headers }]));
    const settings = { permissions: { allow: rules(spec.permissions.allow), deny: rules(spec.permissions.deny) } };
    // P18.1 D4: the flags an interactive session shares with a turn, so the two get the same connectors and permissions (L3).
    const flags = [
      `--model ${quote(spec.run.model.id)} --permission-mode ${BASELINE_MODE}`,
      `--append-system-prompt ${quote(instructionText(spec))}`,
      `--mcp-config ${quote(JSON.stringify({ mcpServers }))} --settings ${quote(JSON.stringify(settings))}`,
    ];
    const home = `CLAUDE_CONFIG_DIR=${harnessHome("claude-code")} claude`;
    if (launch.mode === "interactive") {
      const { id, resume } = launch.harnessSession;
      return [home, ...flags, resume ? `--resume ${quote(id)}` : `--session-id ${quote(id)}`].join(" ");
    }
    return [
      `${home} -p --output-format stream-json --verbose --include-partial-messages`,
      ...flags,
      ...(launch.resumeId ? [`--resume ${quote(launch.resumeId)}`] : []),
      `-- ${quote(launch.prompt)}`,
    ].join(" ");
  },

  parse: parser(Line, toLine),

  contextTokens(text) {
    try {
      const line = CallContext.safeParse(JSON.parse(text));
      return line.success ? line.data : undefined;
    } catch {
      return undefined; // not JSON: stderr or noise (parser.ts)
    }
  },
};
