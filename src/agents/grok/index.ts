// Grok Build (xAI's `grok` CLI). One provider in the common shape (src/agents/agent.ts): the same interactive and local launches as Codex,
// reached through the registry (src/agents/registry.ts). Its home is set with GROK_HOME, so the session's config dir is the agent's home.
//
// Not verified against a running CLI (the docs were read, not a binary): the instructions file name, the resume flag in interactive mode,
// the model endpoint paths the proxy serves, and the login file's format (./login.ts). Headless runs and MCP servers are refused, not guessed.

import { quote } from "../../sandbox/shell.ts";
import { ModelId, instructionText, type AgentProvider, type HarnessSpec, type Launch } from "../agent.ts";
import { AUTH_FILE, kindOf, localLogin, parseAuth, tokenOf } from "./login.ts";

/** Grok's config dir name, under the session's own folder (src/agents/paths.ts sessionDir). */
const DIR = "grok";

/** The proxy's view of xAI's API: the one upstream, the base URL Grok reads, and the one header a credential goes in. */
const PROXY: AgentProvider["proxy"] = {
  upstream: "https://api.x.ai",
  paths: ["/v1/responses", "/v1/chat/completions"],
  baseUrlEnv: "GROK_XAI_API_BASE_URL",
  baseUrl: (origin) => `${origin}/v1`,
  keyEnv: "XAI_API_KEY",
  auth: ({ secret }) => ["authorization", `Bearer ${secret}`],
};

/** The shell command that writes the instructions into the agent's home, where Grok is told to read them. */
const writeInstructions = (dir: string, spec: HarnessSpec) => `mkdir -p ${dir} && printf %s ${quote(instructionText(spec))} >${dir}/AGENTS.md`;

export const grok: AgentProvider = {
  name: "grok",
  binary: "grok",
  dir: DIR,
  // The model ids the docs name. The list is short on purpose: an id not verified here is not offered.
  models: [
    { id: "grok-build", name: "Grok Build" },
    { id: "grok-4.7", name: "Grok 4.7" },
  ],
  login: {
    provider: "xai",
    file: AUTH_FILE,
    parse: parseAuth,
    tokenOf,
    local: localLogin,
    kindOf,
  },
  headless: false,
  proxy: PROXY,
  command(spec: HarnessSpec, launch: Launch) {
    if (launch.mode === "headless") throw new Error("grok takes its prompt on the command line; the file-based headless run is Claude Code only (P21.3)");
    if (launch.mode === "turn") throw new Error("grok has no turn launch yet: its headless runs are not wired (src/agents/grok/index.ts)");
    if (spec.mcp_servers.length > 0) throw new Error("grok takes no MCP servers from agentbase yet");
    const { harnessSession, configDir } = launch;
    // A session has its own GROK_HOME, so `--continue` continues that session's conversation and no other.
    const resume = harnessSession.resume ? " --continue" : "";
    return `${writeInstructions(configDir, spec)} && GROK_HOME=${configDir} grok${resume} -m ${quote(spec.run.model.id)} --always-approve`;
  },
  local({ origin, key, model }) {
    const env = `${PROXY.baseUrlEnv}=${PROXY.baseUrl(origin)} ${PROXY.keyEnv}=${key}`;
    return `${env} grok -m ${ModelId.parse(model)} --always-approve`;
  },
};
