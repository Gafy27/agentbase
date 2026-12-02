// Codex adapter (P3.2 D1, D3, D4, D6). Instructions go in the global instructions file of a private Codex home; the MCP
// servers go in as -c overrides, so there is no config file to render. Session files are kept (no ephemeral flag): resume
// needs them.

import { z } from "zod";
import { quote } from "../sandbox/adapter.ts";
import type { HarnessAdapter, HarnessLine } from "../worker/ports.ts";
import { parser } from "./parser.ts";
import { harnessHome, instructionText, type HarnessSpec } from "./spec.ts";

/** Items Codex runs for the agent. Each is a tool call when it starts and a tool result when it completes. */
const TOOL_ITEMS = ["command_execution", "file_change", "mcp_tool_call", "web_search"];

const Item = z.object({ type: z.string() }).loose();

const Line = z.discriminatedUnion("type", [
  z.object({ type: z.literal("thread.started"), thread_id: z.string() }),
  z.object({ type: z.enum(["item.started", "item.completed"]), item: Item }),
  z.object({ type: z.literal("turn.completed"), usage: z.unknown() }),
  z.object({ type: z.literal("turn.failed"), error: z.object({ message: z.string() }) }),
]);

function toLine(line: z.infer<typeof Line>): HarnessLine | null {
  switch (line.type) {
    case "thread.started": return { kind: "turn_started", payload: {}, harness_session_id: line.thread_id };
    case "turn.completed": return { kind: "turn_completed", payload: { usage: line.usage } };
    case "turn.failed": return { kind: "turn_failed", payload: { reason: line.error.message } };
    case "item.started":
      return TOOL_ITEMS.includes(line.item.type) ? { kind: "tool_call", payload: line.item } : null;
    case "item.completed":
      if (line.item.type === "agent_message") return { kind: "message", payload: line.item };
      return TOOL_ITEMS.includes(line.item.type) ? { kind: "tool_result", payload: line.item } : null;
  }
}

/**
 * One MCP server as a TOML value, in double quotes for the shell. Header placeholders (${NAME}) are left for the shell
 * to fill from the sandbox environment, because Codex does not expand them. Anything else is escaped.
 */
const mcpOverride = ({ name, url, headers }: HarnessSpec["mcp_servers"][number]) => {
  const toml = `mcp_servers.${name}={url=${JSON.stringify(url)},http_headers={${Object.entries(headers).map(([k, v]) => `${JSON.stringify(k)}=${JSON.stringify(v)}`)}}}`;
  return `-c "${toml.replace(/\$\{[A-Za-z_]\w*\}|[\\"`$]/g, (m) => (m.length > 1 ? m : `\\${m}`))}"`;
};

export const codex: HarnessAdapter = {
  command(spec, prompt, resumeId) {
    const home = harnessHome("codex");
    return [
      `mkdir -p ${home} && printf %s ${quote(instructionText(spec))} >${home}/AGENTS.md &&`,
      // D3: full access, because the provider sandbox is the isolation Codex asks for.
      `CODEX_HOME=${home} codex exec${resumeId ? " resume" : ""} --json --skip-git-repo-check --dangerously-bypass-approvals-and-sandbox`,
      `-m ${quote(spec.run.model.id)}`,
      ...spec.mcp_servers.map(mcpOverride),
      `-- ${resumeId ? `${quote(resumeId)} ` : ""}${quote(prompt)}`,
    ].join(" ");
  },

  parse: parser(Line, toLine),
};
