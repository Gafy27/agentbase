// Claude Code adapter (P3.2 D1-D3, D5, D6). Everything the spec says goes in on the command line, so nothing is written
// to disk and nothing can land in the agent's working directory (L1). The launch is interactive (P18.1): the harness's own terminal UI.

import { quote } from "../sandbox/adapter.ts";
import type { HarnessAdapter } from "../ports.ts";
import { instructionText, type HarnessSpec, type Launch } from "./spec.ts";

/** Q11, proposed option A: edits are allowed; whatever else would prompt is denied, since nobody is there to answer. */
const BASELINE_MODE = "acceptEdits";

/** Spec tool names are lowercase (`bash`); Claude Code's are capitalized (`Bash`), except MCP tools. */
const toolName = (tool: string) => (tool.startsWith("mcp__") ? tool : tool[0]!.toUpperCase() + tool.slice(1));
const rules = (list: HarnessSpec["permissions"]["allow"]) => list.map((r) => `${toolName(r.tool)}${r.match ? `(${r.match})` : ""}`);

export const claudeCode: HarnessAdapter = {
  command(spec, launch: Extract<Launch, { mode: "interactive" }>) {
    const mcpServers = Object.fromEntries(spec.mcp_servers.map(({ name, url, headers }) => [name, { type: "http", url, headers }]));
    const settings = { permissions: { allow: rules(spec.permissions.allow), deny: rules(spec.permissions.deny) } };
    // P18.1 D4: the flags are the session's own. The login is in launch.configDir, placed there before the command runs (src/claude/login.ts).
    const flags = [
      `--model ${quote(spec.run.model.id)} --permission-mode ${BASELINE_MODE}`,
      `--append-system-prompt ${quote(instructionText(spec))}`,
      `--mcp-config ${quote(JSON.stringify({ mcpServers }))} --settings ${quote(JSON.stringify(settings))}`,
    ];
    const { id, resume } = launch.harnessSession;
    return [`CLAUDE_CONFIG_DIR=${launch.configDir} claude`, ...flags, resume ? `--resume ${quote(id)}` : `--session-id ${quote(id)}`].join(" ");
  },
};
