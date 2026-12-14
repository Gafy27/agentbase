// Claude Code adapter (P3.2 D1-D3, D5, D6). Everything the spec says goes in on the command line, so nothing is written to disk and nothing can
// land in the agent's working directory (L1). An interactive launch is the harness's own terminal UI (P18.1). A headless launch is one turn of an
// agent session (P21.3): `claude -p` reads the prompt from its file and writes stream-json, one object per line (src/agent/stream.ts). A
// headless launch takes its permission mode and its allow list from the session's policy, and its PreToolUse hook asks the client (P21.4).

import { z } from "zod";
import { CLAUDE_MODE, ClaudeMode, allowedWithoutAsking } from "../agent/approvals.ts";
import { LOGIN_FILE } from "../claude/native.ts";
import { quote } from "../sandbox/adapter.ts";
import type { HarnessAdapter } from "../ports.ts";
import { instructionText, type HarnessSpec, type Launch } from "./spec.ts";

/** Interactive sessions keep their own baseline (src/session/interactive.ts): edits are accepted, the rest is denied by the allow list. */
const BASELINE_MODE = ClaudeMode.enum.acceptEdits;
/** The output of a headless run: one JSON object per line, as the P21.1 capture recorded it. */
const OutputFormat = z.enum(["stream-json"]);
/** The tools that may read or write the login file. They are denied in every launch, whatever the policy (P21.4). */
const LoginTool = z.enum(["Read", "Edit", "Write"]);
const LOGIN_DENY = LoginTool.options.map((tool) => `${tool}(**/${LOGIN_FILE})`);

/** Spec tool names are lowercase (`bash`); Claude Code's are capitalized (`Bash`), except MCP tools. */
const toolName = (tool: string) => (tool.startsWith("mcp__") ? tool : tool[0]!.toUpperCase() + tool.slice(1));
const rules = (list: HarnessSpec["permissions"]["allow"]) => list.map((r) => `${toolName(r.tool)}${r.match ? `(${r.match})` : ""}`);

export const claudeCode: HarnessAdapter = {
  command(spec, launch: Exclude<Launch, { mode: "turn" }>) {
    const mcpServers = Object.fromEntries(spec.mcp_servers.map(({ name, url, headers }) => [name, { type: "http", url, headers }]));
    const headless = launch.mode === "headless" ? launch : undefined;
    // A headless session allows what its policy allows; any other tool goes to the hook. `all` allows the spec's list (bypass mode).
    const allowed = headless && allowedWithoutAsking(headless.policy);
    const settings = {
      permissions: { allow: allowed ? [...allowed] : rules(spec.permissions.allow), deny: [...rules(spec.permissions.deny), ...LOGIN_DENY] },
      ...(headless?.approval && {
        hooks: { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: headless.approval.command, timeout: headless.approval.timeoutSeconds }] }] },
      }),
    };
    // P18.1 D4: the flags are the session's own. The login is in launch.configDir, placed there before the command runs (src/claude/login.ts).
    const mode = headless ? CLAUDE_MODE[headless.policy] : BASELINE_MODE;
    const flags = [
      `--model ${quote(spec.run.model.id)} --permission-mode ${mode}`,
      `--append-system-prompt ${quote(instructionText(spec))}`,
      `--mcp-config ${quote(JSON.stringify({ mcpServers }))} --settings ${quote(JSON.stringify(settings))}`,
    ];
    const { id, resume } = launch.harnessSession;
    const conversation = resume ? `--resume ${quote(id)}` : `--session-id ${quote(id)}`;
    if (launch.mode === "interactive") return [`CLAUDE_CONFIG_DIR=${launch.configDir} claude`, ...flags, conversation].join(" ");
    return [`CLAUDE_CONFIG_DIR=${launch.configDir} claude -p --output-format ${OutputFormat.enum["stream-json"]} --verbose`, ...flags, conversation, `< ${launch.promptFile}`].join(" ");
  },
};
