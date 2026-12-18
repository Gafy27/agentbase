import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeCode } from "./claude-code/index.ts";
import { codex } from "./codex/index.ts";
import { grok } from "./grok/index.ts";
import { AGENT_LIST, agentForLogin, agentNamed } from "./registry.ts";
import { HarnessSpec } from "./agent.ts";

// The spec an agent runs with: one instruction, one MCP server, and allow and deny rules. Written here, so no file is read.
const spec = HarnessSpec.parse({
  run: { agent: "claude-code", model: { id: "claude-sonnet-5-5" } },
  instructions: [{ content: { text: "You triage support tickets. For each ticket, read the linked issue,\nlabel it by area and priority, and write one sentence explaining why.\nNever close a ticket." } }],
  mcp_servers: [{ name: "linear", url: "https://mcp.linear.app/mcp", headers: { Authorization: "Bearer ${LINEAR_TOKEN}" } }],
  permissions: {
    allow: [{ tool: "read", match: null }, { tool: "grep", match: null }],
    deny: [{ tool: "bash", match: "rm -rf *" }, { tool: "bash", match: "git push --force*" }],
  },
});
const asCodex = { ...spec, run: { agent: "codex", model: { id: "gpt-6.1-terra" } }, mcp_servers: [], permissions: { allow: [], deny: [] } };
const evil = `it's "quoted" $(touch pwned) \`id\` $HOME`;

/** Runs a command string through sh with `claude` and `codex` replaced by a stub that prints its arguments, one per line. */
function run(command: string, env: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "agents-"));
  for (const bin of ["claude", "codex"]) {
    writeFileSync(join(dir, bin), `#!/bin/sh\nprintf 'CONFIG=%s\\n' "$CLAUDE_CONFIG_DIR$CODEX_HOME"\nfor a in "$@"; do printf 'ARG=%s\\n' "$a"; done\n`);
    chmodSync(join(dir, bin), 0o755);
  }
  const out = execFileSync("sh", ["-c", command], { cwd: dir, env: { PATH: `${dir}:${process.env.PATH}`, HOME: dir, ...env }, encoding: "utf8" });
  const lines = out.split("\n");
  return { dir, args: lines.filter((l) => l.startsWith("ARG=")).map((l) => l.slice(4)), config: lines[0]!.slice(7) };
}
const after = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

test("claude code marks a bypass launch as a sandbox (IS_SANDBOX=1), since Claude Code refuses bypass as root without it; other launches are unchanged", () => {
  const session = { id: "s-4", resume: false };
  const headless = (policy: "ask" | "edits" | "all") => claudeCode.command(spec, { mode: "headless", promptFile: "$HOME/prompt", harnessSession: session, configDir: "$HOME/claude", policy, approval: null });
  assert.ok(headless("all").startsWith("IS_SANDBOX=1 CLAUDE_CONFIG_DIR="));
  assert.match(headless("all"), /--permission-mode bypassPermissions/);
  assert.ok(!headless("edits").includes("IS_SANDBOX"));
  assert.ok(!headless("ask").includes("IS_SANDBOX"));
  assert.ok(!claudeCode.command(spec, { mode: "interactive", harnessSession: session, configDir: "$HOME/claude" }).includes("IS_SANDBOX"));
});

test("claude code interactive: no print mode and no prompt; the connectors and permissions the spec names; a new or resumed session id", () => {
  const dir = '"$HOME/.agentbase/sessions/0b6f2c1e-2d4a-4c55-9a0e-6f1f2a3b4c5d/claude"';
  const own = run(claudeCode.command(spec, { mode: "interactive", harnessSession: { id: "s-2", resume: false }, configDir: dir }));
  const fresh = own.args;
  const resumed = run(claudeCode.command(spec, { mode: "interactive", harnessSession: { id: "s-2", resume: true }, configDir: dir })).args;
  assert.equal(own.config, `${own.dir}/.agentbase/sessions/0b6f2c1e-2d4a-4c55-9a0e-6f1f2a3b4c5d/claude`, "the CLI reads its own config directory, not the shared one");
  assert.ok(!fresh.includes("-p") && !fresh.includes("--") && !fresh.includes("--output-format"), "no print mode, stream flags or prompt");
  assert.equal(after(fresh, "--session-id"), "s-2");
  assert.ok(!fresh.includes("--resume"));
  assert.equal(after(resumed, "--resume"), "s-2");
  assert.ok(!resumed.includes("--session-id"));
  assert.equal(after(fresh, "--model"), "claude-sonnet-5-5");
  assert.equal(after(fresh, "--permission-mode"), "acceptEdits");
  assert.match(after(fresh, "--append-system-prompt")!, /You triage support tickets/);
  // The servers are read from the file the launch places in the config dir, so the path is on the command line and no header is.
  assert.ok(after(fresh, "--mcp-config")!.endsWith("/claude/mcp.json"));
  assert.deepEqual(JSON.parse(claudeCode.mcpFile!(spec.mcp_servers).content), { mcpServers: { linear: { type: "http", url: "https://mcp.linear.app/mcp", headers: { Authorization: "Bearer ${LINEAR_TOKEN}" } } } });
  // The login file is denied in every launch, whatever the spec says.
  assert.deepEqual(JSON.parse(after(fresh, "--settings")!).permissions, {
    allow: ["Read", "Grep"],
    deny: ["Bash(rm -rf *)", "Bash(git push --force*)", "Read(**/.credentials.json)", "Edit(**/.credentials.json)", "Write(**/.credentials.json)"],
  });
});

test("codex: instructions file in a private home; a prompt run takes no MCP servers from agentbase", () => {
  const withServer = { ...asCodex, instructions: [{ content: { text: evil } }], mcp_servers: spec.mcp_servers };
  assert.throws(() => codex.command(withServer, { mode: "turn", prompt: "go", resumeId: null }), /take no MCP servers/);
  const { args, config, dir } = run(codex.command({ ...withServer, mcp_servers: [] }, { mode: "turn", prompt: "go", resumeId: null }), { LINEAR_TOKEN: "tok-en" });
  assert.equal(config, join(dir, ".agentbase/native/codex"));
  assert.equal(readFileSync(join(config, "AGENTS.md"), "utf8"), evil);
  assert.deepEqual(args.slice(0, 2), ["exec", "--json"]);
  assert.equal(args.at(-1), "go");
  assert.throws(() => readFileSync(join(dir, "pwned")));
});

test("codex: its MCP servers are tables in config.toml, with each header as given, and an empty list is an empty file", () => {
  const file = codex.mcpFile!(spec.mcp_servers);
  assert.equal(file.name, "config.toml");
  assert.equal(file.content, '[mcp_servers.linear]\nurl = "https://mcp.linear.app/mcp"\nhttp_headers = { "Authorization" = "Bearer ${LINEAR_TOKEN}" }\n');
  const quoted = codex.mcpFile!([{ name: "box", url: "https://x.example/mcp", headers: { Authorization: 'Bearer a"b\\c' } }]).content;
  assert.ok(quoted.includes('"Authorization" = "Bearer a\\"b\\\\c"'), quoted);
  assert.equal(codex.mcpFile!([]).content, "");
});

test("codex interactive: the MCP file is its config, so no override is on the command line", () => {
  const command = codex.command({ ...asCodex, mcp_servers: spec.mcp_servers }, { mode: "interactive", harnessSession: { id: "s-5", resume: false }, configDir: '"$HOME/x/codex"' });
  assert.ok(!command.includes("mcp_servers"), command);
  assert.ok(command.includes('CODEX_HOME="$HOME/x/codex" codex'), command);
});

test("codex resumes with the exec resume subcommand", () => {
  const { args } = run(codex.command(asCodex, { mode: "turn", prompt: "again", resumeId: "t-1" }));
  assert.deepEqual([args[0], args[1]], ["exec", "resume"]);
  assert.deepEqual(args.slice(-3), ["--", "t-1", "again"]);
});

test("codex interactive: its own config dir as CODEX_HOME, the instructions beside it, and resume --last in that home only", () => {
  const dir = '"$HOME/.agentbase/sessions/0b6f2c1e-2d4a-4c55-9a0e-6f1f2a3b4c5d/codex"';
  const fresh = run(codex.command(asCodex, { mode: "interactive", harnessSession: { id: "s-3", resume: false }, configDir: dir }));
  const resumed = run(codex.command(asCodex, { mode: "interactive", harnessSession: { id: "s-3", resume: true }, configDir: dir }));
  assert.equal(fresh.config, `${fresh.dir}/.agentbase/sessions/0b6f2c1e-2d4a-4c55-9a0e-6f1f2a3b4c5d/codex`);
  assert.equal(after(fresh.args, "-m"), "gpt-6.1-terra");
  assert.ok(!fresh.args.includes("resume"));
  assert.equal(resumed.args[0], "resume");
  assert.deepEqual(resumed.args.slice(0, 2), ["resume", "--last"]);
});

test("the registry holds each agent once, by name, and maps its login provider to it", () => {
  assert.deepEqual(AGENT_LIST.map((a) => a.name), ["claude-code", "codex", "grok"]);
  assert.equal(agentNamed("codex"), codex);
  assert.throws(() => agentNamed("nope"), /no agent named nope/);
  assert.equal(agentForLogin("anthropic"), claudeCode);
  assert.equal(agentForLogin("openai"), codex);
  assert.equal(agentForLogin("xai"), grok);
});

test("codex login: an API key or a sign-in's tokens, and the token a refresh keeps", () => {
  const key = JSON.stringify({ OPENAI_API_KEY: "sk-test-key", tokens: null });
  const signedIn = JSON.stringify({ OPENAI_API_KEY: null, tokens: { access_token: "at-1", refresh_token: "rt-1" } });
  assert.equal(codex.login.tokenOf(key), "sk-test-key");
  assert.equal(codex.login.tokenOf(signedIn), "at-1");
  assert.throws(() => codex.login.parse("{}"), /neither an API key nor tokens/);
  assert.equal(codex.login.kindOf("sk-proj-abc"), "api-key");
  assert.equal(codex.login.kindOf("sk-ant-api03-abc"), null, "an Anthropic key is not an OpenAI one");
});

test("grok: its home is the session's config dir (GROK_HOME), resume continues it, and a headless run or MCP servers are refused", () => {
  const dir = '"$HOME/.agentbase/sessions/0b6f2c1e-2d4a-4c55-9a0e-6f1f2a3b4c5d/grok"';
  const command = grok.command({ ...spec, run: { agent: "grok", model: { id: "grok-4.7" } }, mcp_servers: [], permissions: { allow: [], deny: [] } }, { mode: "interactive", harnessSession: { id: "s-4", resume: true }, configDir: dir });
  assert.ok(command.endsWith(`GROK_HOME=${dir} grok --continue -m 'grok-4.7' --always-approve`), command);
  assert.throws(() => grok.command(spec, { mode: "interactive", harnessSession: { id: "s-5", resume: false }, configDir: dir }), /no MCP servers/);
  assert.throws(() => grok.command(asCodex, { mode: "turn", prompt: "go", resumeId: null }), /no turn launch yet/);
  assert.equal(grok.headless, null);
  assert.notEqual(claudeCode.headless, null);
});

test("grok login: the sign-in grok login writes, and no API key; the token a refresh changes is the access token", () => {
  const signIn = (key: string) => JSON.stringify({ "cursor::session": { key, refresh_token: "r-1", auth_mode: "oidc", expires_at: "2027-01-01T00:00:00Z" } });
  assert.equal(grok.login.tokenOf(signIn("a-1")), "a-1");
  assert.notEqual(grok.login.tokenOf(signIn("a-2")), grok.login.tokenOf(signIn("a-1")), "a refreshed sign-in is a new token");
  assert.equal(grok.login.kindOf("xai-abc"), null, "a pasted key is not a Grok login");
  assert.throws(() => grok.login.parse(JSON.stringify({ XAI_API_KEY: "xai-1" })), "an API key file is not a Grok login");
  assert.throws(() => grok.login.parse("{}"), "an empty file signs nothing in");
  assert.throws(() => grok.login.parse(JSON.stringify({ s: { key: "a" } })), "a sign-in without a refresh token is refused");
});

test("an API key becomes the agent's own login file, which its login reads back; an agent whose file holds no key has none", () => {
  assert.equal(codex.login.tokenOf(codex.login.fromApiKey!("sk-proj-key")), "sk-proj-key");
  assert.equal(claudeCode.login.fromApiKey, undefined);
});

