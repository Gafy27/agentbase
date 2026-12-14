// Codex adapter (P3.2 D1, D3, D4, D6). Instructions go in the global instructions file of a private Codex home; the MCP
// servers go in as -c overrides, so there is no config file to render. Session files are kept (no ephemeral flag): resume
// needs them.

import { quote } from "../sandbox/adapter.ts";
import type { HarnessAdapter } from "../ports.ts";
import { harnessHome, instructionText, type HarnessSpec, type Launch } from "./spec.ts";

/**
 * One MCP server as a TOML value, in double quotes for the shell. Header placeholders (${NAME}) are left for the shell
 * to fill from the sandbox environment, because Codex does not expand them. Anything else is escaped.
 */
const mcpOverride = ({ name, url, headers }: HarnessSpec["mcp_servers"][number]) => {
  const toml = `mcp_servers.${name}={url=${JSON.stringify(url)},http_headers={${Object.entries(headers).map(([k, v]) => `${JSON.stringify(k)}=${JSON.stringify(v)}`)}}}`;
  return `-c "${toml.replace(/\$\{[A-Za-z_]\w*\}|[\\"`$]/g, (m) => (m.length > 1 ? m : `\\${m}`))}"`;
};

export const codex: HarnessAdapter = {
  command(spec, launch: Launch) {
    // No interactive launch until B-122; the caller refuses one before it gets here (P18.1 non-goals).
    if (launch.mode === "interactive") throw new Error("codex has no interactive launch (B-122)");
    if (launch.mode === "headless") throw new Error("codex takes its prompt on the command line; the file-based turn is Claude Code only (P21.3)");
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
};
