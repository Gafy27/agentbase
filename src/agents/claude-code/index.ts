// Claude Code (P3.2, P18.1, P19.2). Everything the spec says goes in on the command line, so nothing is written to disk and nothing can
// land in the agent's working directory. The launch is interactive (P18.1): the harness's own terminal UI.

import { z } from "zod";
import { quote } from "../../sandbox/shell.ts";
import { ModelId, type AgentProvider, type HarnessSpec, type HeadlessRun, type Launch } from "../agent.ts";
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

/** Q11, proposed option A: edits are allowed; whatever else would prompt is denied, since nobody is there to answer. */
const BASELINE_MODE = ClaudeMode.enum.acceptEdits;
/** The output of a headless run: one JSON object per line, as the P21.1 capture recorded it. */
const OutputFormat = z.enum(["stream-json"]);
/** The tools that may read or write the login file. They are denied in every launch, whatever the policy (P21.4). */
const LoginTool = z.enum(["Read", "Edit", "Write"]);
const LOGIN_DENY = LoginTool.options.map((tool) => `${tool}(**/${CREDENTIALS_FILE})`);

/** Spec tool names are lowercase (`bash`); Claude Code's are capitalized (`Bash`), except MCP tools. */
const toolName = (tool: string) => (tool.startsWith("mcp__") ? tool : tool[0]!.toUpperCase() + tool.slice(1));
const rules = (list: HarnessSpec["permissions"]["allow"]) => list.map((r) => `${toolName(r.tool)}${r.match ? `(${r.match})` : ""}`);

/**
 * Claude Code's first-run answers (B-145): onboarding, the theme, the folder trust, and the approval of the placeholder key. Claude Code
 * keys the approval on the key's last 20 characters, so the placeholder is approved whole. It goes to `$HOME/.claude.json`.
 */
const presetScript = (key: string): string => {
  const trust = "{hasTrustDialogAccepted:true}";
  return `const fs=require('fs');const h=process.env.HOME;const cwd=process.cwd();const trust=${trust};
fs.writeFileSync(h+'/.claude.json',JSON.stringify({hasCompletedOnboarding:true,theme:'dark',customApiKeyResponses:{approved:['${key}'],rejected:[]},projects:{[h]:trust,[cwd]:trust}}));`;
};

/** The proxy's view of Anthropic's API: the one upstream, the base URL Claude Code reads, and the header each kind of credential goes in. */
const PROXY: AgentProvider["proxy"] = {
  upstream: "https://api.anthropic.com",
  paths: ["/v1/messages"],
  baseUrlEnv: "ANTHROPIC_BASE_URL",
  baseUrl: (origin) => origin,
  keyEnv: "ANTHROPIC_API_KEY",
  auth: ({ kind, secret }) => (kind === "subscription" ? ["authorization", `Bearer ${secret}`] : ["x-api-key", secret]),
};

export const claudeCode: AgentProvider = {
  name: "claude-code",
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
  proxy: PROXY,
  command(spec: HarnessSpec, launch: Launch) {
    if (launch.mode === "turn") throw new Error("claude-code has no turn launch: its prompts are headless runs (P21.3)");
    const mcpServers = Object.fromEntries(spec.mcp_servers.map(({ name, url, headers }) => [name, { type: "http", url, headers }]));
    const headless = launch.mode === "headless" ? launch : undefined;
    // A headless session allows what its policy allows; any other tool goes to the hook. `all` allows the spec's list (bypass mode).
    const allowed = headless && HEADLESS.allowedWithoutAsking(headless.policy);
    const settings = {
      permissions: { allow: allowed ? [...allowed] : rules(spec.permissions.allow), deny: [...rules(spec.permissions.deny), ...LOGIN_DENY] },
      ...(headless?.approval && {
        hooks: { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: headless.approval.command, timeout: headless.approval.timeoutSeconds }] }] },
      }),
    };
    // P18.1 D4: the flags are the session's own. The login is in launch.configDir, placed there before the command runs (src/agents/login.ts).
    const mode = headless ? CLAUDE_MODE[headless.policy] : BASELINE_MODE;
    const flags = [
      `--model ${quote(spec.run.model.id)} --permission-mode ${mode}`,
      `--append-system-prompt ${quote(spec.instructions.map((i) => i.content.text).join("\n\n"))}`,
      `--mcp-config ${quote(JSON.stringify({ mcpServers }))} --settings ${quote(JSON.stringify(settings))}`,
    ];
    const { id, resume } = launch.harnessSession;
    const conversation = resume ? `--resume ${quote(id)}` : `--session-id ${quote(id)}`;
    if (launch.mode === "interactive") return [`CLAUDE_CONFIG_DIR=${launch.configDir} claude`, ...flags, conversation].join(" ");
    return [`CLAUDE_CONFIG_DIR=${launch.configDir} claude -p --output-format ${OutputFormat.enum["stream-json"]} --verbose`, ...flags, conversation, `< ${launch.promptFile}`].join(" ");
  },
  local({ origin, key, model }) {
    // A local run continues the conversation when the HOME already holds one (a project file under $HOME/.claude/projects).
    const preset = `node -e "$(echo ${Buffer.from(presetScript(key)).toString("base64")} | base64 -d)"`;
    const continuing = `if [ -n "$(ls -A "$HOME/.claude/projects" 2>/dev/null)" ]; then CONTINUE=--continue; else CONTINUE=; fi`;
    const env = `${PROXY.baseUrlEnv}=${PROXY.baseUrl(origin)} ${PROXY.keyEnv}=${key}`;
    const launch = `${env} claude $CONTINUE --model ${ModelId.parse(model)}`;
    return `${preset}; ${continuing}; ${launch}`;
  },
};
