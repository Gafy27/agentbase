import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nativeDir } from "../agents/paths.ts";
import { Config } from "../config.ts";
import { seal } from "../credentials/vault.ts";
import { createMachine, saveToolConnection } from "../storage/store.ts";
import { tempDb } from "../test-db.ts";
import { envFile, LaunchInput, planLaunch, type LaunchPlan } from "./launch.ts";
import { codex } from "../agents/codex/index.ts";
import { claudeCode } from "../agents/claude-code/index.ts";
import { HarnessSpec } from "../agents/agent.ts";

const KEY = randomBytes(32);
const SANDBOX = { provider: "e2b", cpu: 2, memory_gib: 4, timeout_minutes: 10, image: null, connection: null } as const;
const tools = { env: Config.parse({}).connectors };
const SERVER = { name: "composio", url: "https://backend.composio.dev/tool_router/s-1/mcp", headers: { Authorization: "Bearer session-credential" } };

/** One user and one machine in a temporary SQLite file, removed when the test ends. */
function setup(t: { after: (fn: () => void) => void }, agent = "claude-code") {
  const db = tempDb();
  t.after(db.close);
  const { user } = db;
  const machine = createMachine(db, user, "dev", SANDBOX).machine.id;
  const input = LaunchInput.parse({ user, machine, session: randomUUID(), agent, model: "claude-sonnet-5-5", config_dir: nativeDir("claude") });
  return { db, user, machine, input };
}

test("with no connections and no tools, nothing is wired: no env, no MCP server, and the agent's file is empty", async (t) => {
  const { db, input } = setup(t);
  const plan = await planLaunch(db, { tools, secret: KEY }, input, null);
  assert.deepEqual(plan.env, {});
  assert.deepEqual(plan.spec.mcp_servers, []);
  assert.deepEqual(plan.configFiles.map((f) => f.name), ["mcp.json"], "the file is written even when empty, so an earlier entry is replaced");
  assert.ok(plan.notices.some((n) => n.startsWith("bitbucket: skipped")));
});

test("the tools are one MCP server: its allow rule is set, and its credential is only in the agent's config file, never in the env", async (t) => {
  const { db, input } = setup(t);
  const plan = await planLaunch(db, { tools, secret: KEY }, input, SERVER);
  assert.deepEqual(plan.spec.mcp_servers, [SERVER]);
  assert.ok(plan.spec.permissions.allow.some((r) => r.tool === "mcp__composio"));
  assert.ok(!Object.values(plan.env).some((v) => v.includes("session-credential")), "the env never carries the credential");
  const [file] = plan.configFiles;
  assert.ok(file?.content.includes("session-credential"), "the agent's file carries the session's credential");
  assert.ok(plan.notices.includes("composio: connected, one MCP server"));
});

test("a Bitbucket key goes to the sandbox itself, as a direct credential", async (t) => {
  const { db, user, input } = setup(t);
  saveToolConnection(db, user, { connector: "bitbucket", account: "", sealed: seal(KEY, "bb-test-key") });
  const plan = await planLaunch(db, { tools, secret: KEY }, input, null);
  assert.equal(plan.env.BITBUCKET_API_KEY, "bb-test-key");
  assert.equal(plan.env.BITBUCKET_API_URL, Config.parse({}).connectors.AGENTBASE_BITBUCKET_API);
  // Bitbucket is also a git provider: the helper answers for bitbucket.org with x-token-auth.
  assert.ok(plan.files.some((f) => f.path.endsWith("bitbucket.json") && f.content.includes("bb-test-key")));
  assert.ok(Object.values(plan.env).some((v) => String(v).includes("bitbucket.org")));
});

test("a GitHub connection with no key is skipped and named; a token connection beside it is used", async (t) => {
  const { db, user, input } = setup(t);
  saveToolConnection(db, user, { connector: "github", account: "old", details: { installation_id: 1 } });
  const skipped = await planLaunch(db, { tools, secret: KEY }, input, null);
  assert.ok(skipped.notices.includes("github: skipped, old has no key; connect it again"));
  saveToolConnection(db, user, { connector: "github", account: "", sealed: seal(KEY, "ghp_test") });
  const plan = await planLaunch(db, { tools, secret: KEY }, input, null);
  assert.ok(plan.files.some((f) => f.content.includes("ghp_test")));
});

test("GitHub and GitLab tokens share one helper and both hosts appear in the launch plan", async (t) => {
  const { db, user, input } = setup(t);
  saveToolConnection(db, user, { connector: "github", account: "", sealed: seal(KEY, "ghp_both") });
  saveToolConnection(db, user, {
    connector: "gitlab", account: "gitlab.com", sealed: seal(KEY, "glpat_both"),
    details: { provider: "gitlab", base_url: "https://gitlab.com" },
  });
  const plan = await planLaunch(db, { tools, secret: KEY }, input, null);
  assert.ok(plan.files.some((f) => f.content.includes("ghp_both")));
  assert.ok(plan.files.some((f) => f.content.includes("glpat_both")));
  assert.ok(Object.values(plan.env).some((v) => String(v).includes("github.com")));
  assert.ok(Object.values(plan.env).some((v) => String(v).includes("gitlab.com")));
  assert.equal(plan.files.filter((f) => f.path.endsWith("git-credential-agentbase")).length, 1);
  assert.ok(plan.path.includes("/tmp/agentbase/bin"));
  assert.ok(plan.files.some((f) => f.path === "/tmp/agentbase/bin/gh"));
  assert.match(envFile(plan), /PATH=.*\/tmp\/agentbase\/bin/);
});

test("Claude Code reads the box's MCP server from its config file: the command names the file, never the credential", () => {
  const spec = HarnessSpec.parse({
    run: { agent: "claude-code", model: { id: "claude-sonnet-5-5" } },
    instructions: [],
    mcp_servers: [SERVER],
    permissions: { allow: [], deny: [] },
  });
  const file = claudeCode.mcpFile!([SERVER]);
  const command = claudeCode.command(spec, { mode: "interactive", harnessSession: { id: "s-1", resume: false }, configDir: '"$AGENT_CONFIG_DIR"' });
  assert.ok(command.includes('--mcp-config "$AGENT_CONFIG_DIR"/mcp.json'), command);
  assert.ok(!command.includes("session-credential"), "the credential is not on the command line");
  assert.equal(file.name, "mcp.json");
  assert.deepEqual(JSON.parse(file.content), { mcpServers: { composio: { type: "http", url: SERVER.url, headers: SERVER.headers } } });
});

test("a launch with no tools does not reference an MCP config for Claude Code", () => {
  const spec = HarnessSpec.parse({ run: { agent: "claude-code", model: { id: "claude-sonnet-5-5" } }, instructions: [], mcp_servers: [], permissions: { allow: [], deny: [] } });
  const command = claudeCode.command(spec, { mode: "interactive", harnessSession: { id: "s-1", resume: false }, configDir: '"$AGENT_CONFIG_DIR"' });
  assert.ok(!command.includes("--mcp-config"));
});

test("a connector's variable reaches the agent from the env file, and the typed command carries no value (codex writes its instructions first)", () => {
  const spec = HarnessSpec.parse({
    run: { agent: "codex", model: { id: "gpt-6.1-terra" } },
    instructions: [{ content: { text: "be brief" } }],
    mcp_servers: [],
    permissions: { allow: [], deny: [] },
  });
  const secret = "session-value";
  const plan: LaunchPlan = { env: { GH_TOKEN: secret }, spec, files: [], path: [], systemFiles: [], configFiles: [], notices: [] };
  const command = codex.command(plan.spec, { mode: "interactive", harnessSession: { id: "s-1", resume: false }, configDir: '"$HOME/.agentbase/sessions/s-1/codex"' });
  assert.ok(!command.includes(secret), "the value is not in the typed command");
  // A stub codex prints the variable it sees, so the check runs the real env file and the real command.
  const dir = mkdtempSync(join(tmpdir(), "launch-env-"));
  writeFileSync(join(dir, "codex"), '#!/bin/sh\nprintf "%s" "$GH_TOKEN"\n');
  chmodSync(join(dir, "codex"), 0o755);
  const out = execFileSync("sh", ["-c", `${envFile(plan)}${command}`], { env: { PATH: `${dir}:${process.env.PATH}`, HOME: dir }, encoding: "utf8" });
  assert.equal(out, secret);
});

test("Codex's launch carries its one MCP entry in config.toml, and a renewed session's headers replace the old ones in the rewrite", async (t) => {
  const { db, input } = setup(t, "codex");
  const first = { name: "composio", url: "https://backend.composio.dev/tool_router/s-1/mcp", headers: { Authorization: "Bearer first-credential" } };
  const renewed = { name: "composio", url: "https://backend.composio.dev/tool_router/s-2/mcp", headers: { Authorization: "Bearer second-credential" } };
  const before = await planLaunch(db, { tools, secret: KEY }, input, first);
  const [config] = before.configFiles;
  assert.equal(config?.name, "config.toml");
  assert.ok(config?.content.includes('[mcp_servers.composio]') && config.content.includes('"Bearer first-credential"'));
  const after = await planLaunch(db, { tools, secret: KEY }, input, renewed);
  assert.ok(after.configFiles[0]?.content.includes("Bearer second-credential") && !after.configFiles[0]?.content.includes("first-credential"),
    "the launch rewrites the file, so the old credential is replaced");
  assert.ok(!after.configFiles[0]?.content.includes("s-1"), "and the old endpoint is gone");
});
