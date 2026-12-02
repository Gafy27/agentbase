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
  command(spec, prompt, resumeId) {
    const mcpServers = Object.fromEntries(spec.mcp_servers.map(({ name, url, headers }) => [name, { type: "http", url, headers }]));
    const settings = { permissions: { allow: rules(spec.permissions.allow), deny: rules(spec.permissions.deny) } };
    return [
      `CLAUDE_CONFIG_DIR=${harnessHome("claude-code")} claude -p --output-format stream-json --verbose --include-partial-messages`,
      `--model ${quote(spec.run.model.id)} --permission-mode ${BASELINE_MODE}`,
      `--append-system-prompt ${quote(instructionText(spec))}`,
      `--mcp-config ${quote(JSON.stringify({ mcpServers }))} --settings ${quote(JSON.stringify(settings))}`,
      ...(resumeId ? [`--resume ${quote(resumeId)}`] : []),
      `-- ${quote(prompt)}`,
    ].join(" ");
  },

  parse: parser(Line, toLine),
};
