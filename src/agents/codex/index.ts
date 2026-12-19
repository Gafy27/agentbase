// Codex. Instructions go in the global instructions file of the agent's own home (CODEX_HOME), and the MCP servers go in
// as -c overrides, so there is no config file to render. Session files are kept (no ephemeral flag): resume needs them.

import { quote } from "../../sandbox/shell.ts";
import { nativeDir } from "../paths.ts";
import { instructionText, type AgentProvider, type HarnessSpec, type Launch } from "../agent.ts";
import { AUTH_FILE, fromApiKey, kindOf, localLogin, parseAuth, refreshDue, refreshLogin, tokenOf } from "./login.ts";

/** The file Codex reads its config from, in its home (CODEX_HOME). Its MCP servers are the `mcp_servers` tables in it. */
export const CONFIG_FILE = "config.toml";

/**
 * The MCP servers as TOML tables. Every string is a JSON string, which is a valid TOML basic string for these values, so a header value cannot
 * break the file. An empty list is an empty file, so a launch with no tools overwrites an earlier entry.
 */
export const mcpToml = (servers: HarnessSpec["mcp_servers"]): string => servers.map(({ name, url, headers }) => {
  const pairs = Object.entries(headers).map(([key, value]) => `${JSON.stringify(key)} = ${JSON.stringify(value)}`).join(", ");
  return `[mcp_servers.${name}]\nurl = ${JSON.stringify(url)}\nhttp_headers = { ${pairs} }\n`;
}).join("\n");

/** The shell command that writes the instructions into the agent's home (CODEX_HOME), which Codex reads as its global instructions. */
const writeInstructions = (dir: string, spec: HarnessSpec) => `mkdir -p ${dir} && printf %s ${quote(instructionText(spec))} >${dir}/AGENTS.md`;

/** Codex's own home in a sandbox: the native directory the agent's login and instructions are in (src/agents/paths.ts). */
const DIR = "codex";
const HOME_DIR = nativeDir(DIR);

export const codex: AgentProvider = {
  name: "codex",
  label: "Codex",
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
    refreshDue,
    refresh: (text, now) => refreshLogin(text, fetch, now),
  },
  headless: null,
  mcpFile: (servers) => ({ name: CONFIG_FILE, content: mcpToml(servers) }),
  // Codex keeps its servers as `[mcp_servers.<name>]` tables in config.toml in its home (CODEX_HOME).
  homeMcp: {
    format: "toml",
    file: CONFIG_FILE,
    path: ["mcp_servers"],
    entry: ({ url, headers }) => ({ url, http_headers: headers }),
  },
  command(spec: HarnessSpec, launch: Launch) {
    if (launch.mode === "interactive") {
      // A session has its own config dir, so `resume --last` continues that session's conversation and no other.
      const { harnessSession, configDir } = launch;
      const resume = harnessSession.resume ? " resume --last" : "";
      return `${writeInstructions(configDir, spec)} && CODEX_HOME=${configDir} codex${resume} -m ${quote(spec.run.model.id)} --dangerously-bypass-approvals-and-sandbox`;
    }
    if (launch.mode === "headless") throw new Error("codex takes its prompt on the command line; the file-based headless run is Claude Code only");
    if (spec.mcp_servers.length > 0) throw new Error("codex's prompt runs take no MCP servers from agentbase; its interactive sessions do");
    const { prompt, resumeId } = launch;
    return [
      `${writeInstructions(HOME_DIR, spec)} &&`,
      // full access, because the provider sandbox is the isolation Codex asks for.
      `CODEX_HOME=${HOME_DIR} codex exec${resumeId ? " resume" : ""} --json --skip-git-repo-check --dangerously-bypass-approvals-and-sandbox`,
      `-m ${quote(spec.run.model.id)}`,
      `-- ${resumeId ? `${quote(resumeId)} ` : ""}${quote(prompt)}`,
    ].join(" ");
  },
};
