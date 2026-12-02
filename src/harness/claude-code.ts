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

const Block = z.object({ type: z.string() }).loose();
const Content = z.object({ message: z.object({ content: z.array(Block) }) });

const Line = z.discriminatedUnion("type", [
  z.object({ type: z.literal("system"), subtype: z.literal("init"), session_id: z.string() }),
  z.object({ type: z.literal("stream_event"), event: z.object({ type: z.literal("content_block_delta"), delta: z.object({ type: z.literal("text_delta"), text: z.string() }) }) }),
  Content.extend({ type: z.literal("assistant") }),
  Content.extend({ type: z.literal("user") }),
  z.object({ type: z.literal("result"), subtype: z.string(), is_error: z.boolean(), result: z.string().optional(), permission_denials: z.array(z.unknown()).default([]) }),
]);

/** Text deltas are the message events; the whole text blocks that follow them are dropped (they would repeat it). */
function toLine(line: z.infer<typeof Line>): HarnessLine | null {
  switch (line.type) {
    case "system": return { kind: "turn_started", payload: {}, harness_session_id: line.session_id };
    case "stream_event": return { kind: "message", payload: { delta: line.event.delta.text } };
    case "assistant": {
      const call = line.message.content.find((b) => b.type === "tool_use");
      return call ? { kind: "tool_call", payload: call } : null;
    }
    case "user": {
      const result = line.message.content.find((b) => b.type === "tool_result");
      return result ? { kind: "tool_result", payload: result } : null;
    }
    case "result": return line.is_error
      ? { kind: "turn_failed", payload: { reason: line.result ?? line.subtype } }
      : { kind: "turn_completed", payload: { result: line.result, permission_denials: line.permission_denials } };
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
