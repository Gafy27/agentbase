// Claude Code. Everything the spec says goes in on the command line, so nothing is written to disk and nothing can
// land in the agent's working directory. The launch is interactive: the harness's own terminal UI.

import { z } from "zod";
import { quote } from "../../sandbox/shell.ts";
import { type AgentProvider, type HarnessSpec, type HeadlessRun, type Launch } from "../agent.ts";
import { PermissionMode } from "../../agent/approvals.ts";
import { CREDENTIALS_FILE, kindOf, localLogin, parseCredentials } from "./login.ts";
import { createNormalizer, toolKindOf } from "./stream.ts";

/** The `--permission-mode` values Claude Code takes. */
export const ClaudeMode = z.enum(["default", "acceptEdits", "bypassPermissions"]);
export type ClaudeMode = z.infer<typeof ClaudeMode>;
const { ask, edits, all } = PermissionMode.enum;
export const CLAUDE_MODE: Record<PermissionMode, ClaudeMode> = {
  [ask]: ClaudeMode.enum.default,
  [edits]: ClaudeMode.enum.acceptEdits,
  [all]: ClaudeMode.enum.bypassPermissions,
};

/** Claude Code's tool names that a policy runs without a round trip. `all` runs everything, so it has none (null: no hook). */
const READ_TOOLS = ["Read", "Grep", "Glob", "LS"] as const;
const EDIT_TOOLS = ["Edit", "MultiEdit", "Write", "NotebookEdit"] as const;
const ALLOWED_WITHOUT_ASKING: Record<PermissionMode, readonly string[] | null> = {
  [ask]: READ_TOOLS,
  [edits]: [...READ_TOOLS, ...EDIT_TOOLS],
  [all]: null,
};

const HEADLESS: HeadlessRun = {
  allowedWithoutAsking: (policy) => ALLOWED_WITHOUT_ASKING[policy],
  toolKind: toolKindOf,
  normalizer: createNormalizer,
};

/** edits are allowed; whatever else would prompt is denied, since nobody is there to answer. */
const BASELINE_MODE = ClaudeMode.enum.acceptEdits;
/** The output of a headless run: one JSON object per line (src/agents/claude-code/stream.ts). */
const OutputFormat = z.enum(["stream-json"]);
/** The tools that may read or write the login file. They are denied in every launch, whatever the policy. */
const LoginTool = z.enum(["Read", "Edit", "Write"]);
const LOGIN_DENY = LoginTool.options.map((tool) => `${tool}(**/${CREDENTIALS_FILE})`);

/** The file Claude Code reads its MCP servers from, in its config dir (`--mcp-config`). */
export const MCP_FILE = "mcp.json";
/** Claude Code's own user-scope config, in its config dir when CLAUDE_CONFIG_DIR is set. It also holds the person's settings and state. */
export const USER_CONFIG_FILE = ".claude.json";

/** Spec tool names are lowercase (`bash`); Claude Code's are capitalized (`Bash`), except MCP tools. */
const toolName = (tool: string) => (tool.startsWith("mcp__") ? tool : tool[0]!.toUpperCase() + tool.slice(1));
const rules = (list: HarnessSpec["permissions"]["allow"]) => list.map((r) => `${toolName(r.tool)}${r.match ? `(${r.match})` : ""}`);

export const claudeCode: AgentProvider = {
  name: "claude-code",
  label: "Claude Code",
  binary: "claude",
  dir: "claude",
  home: { env: "CLAUDE_CONFIG_DIR", dir: ".claude" },
  models: [
    { id: "claude-opus-5-5", name: "Claude Opus 5.5" },
    { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
    { id: "claude-haiku-5-5", name: "Claude Haiku 5.5" },
  ],
  headless: HEADLESS,
  templates: new URL("./templates/", import.meta.url),
  mcpFile: (servers) => ({
    name: MCP_FILE,
    content: `${JSON.stringify({ mcpServers: Object.fromEntries(servers.map(({ name, url, headers }) => [name, { type: "http", url, headers }])) }, null, 2)}\n`,
  }),
  // With CLAUDE_CONFIG_DIR set, Claude keeps its user-scope servers in `.claude.json` in that directory, under `mcpServers`.
  homeMcp: {
    format: "json",
    file: USER_CONFIG_FILE,
    path: ["mcpServers"],
    entry: ({ url, headers }) => ({ type: "http", url, headers }),
  },
  login: {
    provider: "anthropic",
    file: CREDENTIALS_FILE,
    parse: parseCredentials,
    tokenOf: (text) => parseCredentials(text).claudeAiOauth.accessToken,
    local: localLogin,
    kindOf,
    terms:
      "Anthropic's terms limit Claude subscription tokens to Claude Code and Claude.ai. agentbase spends yours only through the real Claude Code CLI, but your account is the one at risk if Anthropic disagrees. Use an Anthropic API key instead if you need a terms-clean setup.",
  },
  command(spec: HarnessSpec, launch: Launch) {
    if (launch.mode === "turn") throw new Error("claude-code has no turn launch: its prompts are headless runs");
    const headless = launch.mode === "headless" ? launch : undefined;
    // A headless session allows what its policy allows; any other tool goes to the hook. `all` allows the spec's list (bypass mode).
    const allowed = headless && HEADLESS.allowedWithoutAsking(headless.policy);
    const settings = {
      permissions: { allow: allowed ? [...allowed] : rules(spec.permissions.allow), deny: [...rules(spec.permissions.deny), ...LOGIN_DENY] },
      ...(headless?.approval && {
        hooks: { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: headless.approval.command, timeout: headless.approval.timeoutSeconds }] }] },
      }),
    };
    // the flags are the session's own. The login is in launch.configDir, placed there before the command runs (src/agents/login.ts).
    const mode = headless ? CLAUDE_MODE[headless.policy] : BASELINE_MODE;
    // Claude Code refuses bypass mode for root unless IS_SANDBOX=1. A sandbox runs as root (Daytona's does), and bypass is only for sandboxes (src/agent/approvals.ts),
    // so the launch says it is one. The other modes keep the check.
    const env = mode === ClaudeMode.enum.bypassPermissions ? "IS_SANDBOX=1 " : "";
    // The MCP servers are read from the file the launch placed in the config dir: its path is a shell word, so no credential is on the command line.
    const mcp = spec.mcp_servers.length > 0 ? `--mcp-config ${launch.configDir}/${MCP_FILE}` : null;
    const flags = [
      `--model ${quote(spec.run.model.id)} --permission-mode ${mode}`,
      `--append-system-prompt ${quote(spec.instructions.map((i) => i.content.text).join("\n\n"))}`,
      ...(mcp ? [mcp] : []),
      `--settings ${quote(JSON.stringify(settings))}`,
    ];
    const { id, resume } = launch.harnessSession;
    const conversation = resume ? `--resume ${quote(id)}` : `--session-id ${quote(id)}`;
    if (launch.mode === "interactive") return [`${env}CLAUDE_CONFIG_DIR=${launch.configDir} claude`, ...flags, conversation].join(" ");
    return [`${env}CLAUDE_CONFIG_DIR=${launch.configDir} claude -p --output-format ${OutputFormat.enum["stream-json"]} --verbose`, ...flags, conversation, `< ${launch.promptFile}`].join(" ");
  },
};
