// Codex adapter (P3.2 D1, D3, D4, D6). Instructions go in the global instructions file of a private Codex home; the MCP
// servers go in as -c overrides, so there is no config file to render. Session files are kept (no ephemeral flag): resume
// needs them.

import { z } from "zod";
import { quote } from "../sandbox/adapter.ts";
import type { HarnessAdapter, HarnessLine } from "../worker/ports.ts";
import { parser } from "./parser.ts";
import { harnessHome, instructionText, type HarnessSpec } from "./spec.ts";

/**
 * The items this adapter shows (P11.1 D1). Any other item type fails the union and the line is dropped. A status the adapter
 * does not know reads as still running, so a new status never drops the event.
 */
const Status = z.enum(["in_progress", "completed", "failed", "declined"]).catch("in_progress");
const Item = z.discriminatedUnion("type", [
  z.object({ type: z.literal("command_execution"), id: z.string(), command: z.string(), aggregated_output: z.string().default(""), exit_code: z.number().nullable().default(null), status: Status }),
  z.object({ type: z.literal("file_change"), id: z.string(), changes: z.array(z.object({ path: z.string(), kind: z.string() })), status: Status }),
  z.object({
    type: z.literal("mcp_tool_call"), id: z.string(), server: z.string(), tool: z.string(), arguments: z.record(z.string(), z.unknown()).default({}), status: Status,
    result: z.object({ content: z.array(z.object({ text: z.string().optional() })) }).nullable().default(null),
    error: z.object({ message: z.string() }).nullable().default(null),
  }),
  z.object({ type: z.literal("web_search"), id: z.string(), query: z.string() }),
  z.object({ type: z.literal("agent_message"), id: z.string(), text: z.string() }),
]);

const Line = z.discriminatedUnion("type", [
  z.object({ type: z.literal("thread.started"), thread_id: z.string() }),
  z.object({ type: z.literal("item.started"), item: Item }),
  z.object({ type: z.literal("item.completed"), item: Item }),
  z.object({ type: z.literal("turn.completed") }),
  z.object({ type: z.literal("turn.failed"), error: z.object({ message: z.string() }) }),
]);

/** Codex's item types, named as the spec names them (Q69): a shell, a patch, a search, or an MCP tool as `mcp__server__tool`. */
const started = (item: z.infer<typeof Item>): HarnessLine | null => {
  switch (item.type) {
    case "command_execution": return { kind: "tool_call", payload: { id: item.id, name: "shell", input: { command: item.command } } };
    case "mcp_tool_call": return { kind: "tool_call", payload: { id: item.id, name: `mcp__${item.server}__${item.tool}`, input: item.arguments } };
    case "web_search": return { kind: "tool_call", payload: { id: item.id, name: "web_search", input: { query: item.query } } };
    default: return null;
  }
};

/** A file change is shown once, when it completes, as a result with no call (Q65, option B). */
const completed = (item: z.infer<typeof Item>): HarnessLine | null => {
  const result = (output: string, is_error: boolean): HarnessLine => ({ kind: "tool_result", payload: { id: item.id, output, is_error } });
  switch (item.type) {
    case "agent_message": return { kind: "message", payload: { text: item.text } };
    case "command_execution": return result(item.aggregated_output, item.status === "failed" || item.status === "declined" || (item.exit_code ?? 0) !== 0);
    case "file_change": return result(item.changes.map((c) => `${c.kind} ${c.path}`).join("\n"), item.status === "failed");
    case "mcp_tool_call": return result(item.error ? item.error.message : (item.result?.content ?? []).map((c) => c.text ?? "").join("\n"), item.status === "failed");
    case "web_search": return result("", false);
  }
};

function toLine(line: z.infer<typeof Line>): HarnessLine | null {
  switch (line.type) {
    case "thread.started": return { kind: "turn_started", payload: {}, harness_session_id: line.thread_id };
    case "turn.completed": return { kind: "turn_completed", payload: { denied: [] } };
    case "turn.failed": return { kind: "turn_failed", payload: { reason: line.error.message } };
    case "item.started": return started(line.item);
    case "item.completed": return completed(line.item);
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
  command(spec, launch) {
    // No interactive launch until B-122; the caller refuses one before it gets here (P18.1 non-goals).
    if (launch.mode === "interactive") throw new Error("codex has no interactive launch (B-122)");
    const { prompt, resumeId } = launch;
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
