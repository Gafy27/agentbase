// Codex (P3.2 D1, D3, D4, D6). Instructions go in the global instructions file of the agent's own home (CODEX_HOME), and the MCP servers go in
// as -c overrides, so there is no config file to render. Session files are kept (no ephemeral flag): resume needs them.

import { quote } from "../../sandbox/shell.ts";
import { nativeDir } from "../paths.ts";
import { ModelId, instructionText, type AgentProvider, type HarnessSpec, type Launch } from "../agent.ts";
import { AUTH_FILE, fromApiKey, kindOf, localLogin, parseAuth, tokenOf } from "./login.ts";

/**
 * One MCP server as a TOML value, in double quotes for the shell. Header placeholders (${NAME}) are left for the shell
 * to fill from the sandbox environment, because Codex does not expand them. Anything else is escaped.
 */
const mcpOverride = ({ name, url, headers }: HarnessSpec["mcp_servers"][number]) => {
  const toml = `mcp_servers.${name}={url=${JSON.stringify(url)},http_headers={${Object.entries(headers).map(([k, v]) => `${JSON.stringify(k)}=${JSON.stringify(v)}`)}}}`;
  return `-c "${toml.replace(/\$\{[A-Za-z_]\w*\}|[\\"`$]/g, (m) => (m.length > 1 ? m : `\\${m}`))}"`;
};

/** The shell command that writes the instructions into the agent's home (CODEX_HOME), which Codex reads as its global instructions. */
const writeInstructions = (dir: string, spec: HarnessSpec) => `mkdir -p ${dir} && printf %s ${quote(instructionText(spec))} >${dir}/AGENTS.md`;

/** Codex's own home in a sandbox: the native directory the agent's login and instructions are in (src/agents/paths.ts). */
const DIR = "codex";
const HOME_DIR = nativeDir(DIR);

/** The proxy's view of OpenAI's API: the one upstream, the base URL Codex reads (with its /v1), and the one header a credential goes in. */
const PROXY: AgentProvider["proxy"] = {
  upstream: "https://api.openai.com",
  paths: ["/v1/responses"],
  baseUrlEnv: "OPENAI_BASE_URL",
  baseUrl: (origin) => `${origin}/v1`,
  keyEnv: "OPENAI_API_KEY",
  auth: ({ secret }) => ["authorization", `Bearer ${secret}`],
};

export const codex: AgentProvider = {
  name: "codex",
  binary: "codex",
  dir: DIR,
  home: { env: "CODEX_HOME", dir: ".codex" },
  // The models the local Codex lists as selectable, in its own order (its models cache).
  models: [
    { id: "gpt-6.1-terra", name: "GPT-6.1 Terra" },
    { id: "gpt-6.1-sol", name: "GPT-6.1 Sol" },
    { id: "gpt-6-astra", name: "GPT-6 Astra" },
    { id: "gpt-6-sol", name: "GPT-6 Sol" },
    { id: "gpt-6-luna", name: "GPT-6 Luna" },
    { id: "gpt-5.6-sol", name: "GPT-5.6 Sol" },
    { id: "gpt-5.6-terra", name: "GPT-5.6 Terra" },
    { id: "gpt-5.6-luna", name: "GPT-5.6 Luna" },
  ],
  login: {
    provider: "openai",
    file: AUTH_FILE,
    parse: parseAuth,
    tokenOf,
    local: localLogin,
    fromApiKey,
    kindOf,
  },
  headless: null,
  proxy: PROXY,
  command(spec: HarnessSpec, launch: Launch) {
    const mcp = spec.mcp_servers.map(mcpOverride);
    if (launch.mode === "interactive") {
      // A session has its own config dir, so `resume --last` continues that session's conversation and no other.
      const { harnessSession, configDir } = launch;
      const resume = harnessSession.resume ? " resume --last" : "";
      return `${writeInstructions(configDir, spec)} && CODEX_HOME=${configDir} codex${resume} -m ${quote(spec.run.model.id)} --dangerously-bypass-approvals-and-sandbox ${mcp.join(" ")}`;
    }
    if (launch.mode === "headless") throw new Error("codex takes its prompt on the command line; the file-based headless run is Claude Code only (P21.3)");
    const { prompt, resumeId } = launch;
    return [
      `${writeInstructions(HOME_DIR, spec)} &&`,
      // D3: full access, because the provider sandbox is the isolation Codex asks for.
      `CODEX_HOME=${HOME_DIR} codex exec${resumeId ? " resume" : ""} --json --skip-git-repo-check --dangerously-bypass-approvals-and-sandbox`,
      `-m ${quote(spec.run.model.id)}`,
      ...mcp,
      `-- ${resumeId ? `${quote(resumeId)} ` : ""}${quote(prompt)}`,
    ].join(" ");
  },
  local({ origin, key, model }) {
    // Codex keeps its conversations under the session's HOME. `resume --last` continues the latest one, and no picker opens.
    const continuing = `if [ -n "$(ls -A "$HOME/.codex/sessions" 2>/dev/null)" ]; then RESUME="resume --last"; else RESUME=; fi`;
    const env = `${PROXY.baseUrlEnv}=${PROXY.baseUrl(origin)} ${PROXY.keyEnv}=${key}`;
    return `${continuing}; ${env} codex $RESUME -m ${ModelId.parse(model)} --dangerously-bypass-approvals-and-sandbox`;
  },
};
