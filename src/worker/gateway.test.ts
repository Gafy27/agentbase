// P12.1 D4, D5, D8, D13, P14.1 D5, D6: which connections a turn wires in, and what its environment holds.

import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { seal } from "../credentials/vault.ts";
import { breakToolConnection, createOrg, migrate, saveToolConnection } from "../storage/store.ts";
import { HarnessSpec } from "../harness/spec.ts";
import { claudeCode } from "../harness/claude-code.ts";
import { planTools, toolEnv, toolServers, withServers, type ToolSettings } from "./gateway.ts";

const KEY = randomBytes(32);
const SETTINGS: ToolSettings = {
  env: {
    AGENTBASE_GITHUB_URL: "https://agentbase-github.test", AGENTBASE_GITHUB_UPSTREAM: "https://github.com",
    AGENTBASE_GITHUB_APP_SLUG: "agentbase-test", AGENTBASE_GITHUB_BOT_ID: 99, AGENTBASE_FIRECRAWL_URL: "https://agentbase-firecrawl.test",
  },
};
const NOTHING_ENABLED: ToolSettings = { env: {} };
/** The notices and planned tools of one connector only: the planner names every connector that has defaults, and each test is about one. */
const about = (name: string, plan: { planned: { name: string }[]; notices: string[] }) => ({
  planned: plan.planned.filter((t) => t.name === name),
  notices: plan.notices.filter((n) => n.startsWith(`${name}:`)),
});

async function setup() {
  const db = new PGlite();
  await migrate(db);
  const org = await createOrg(db, "acme");
  const user = randomUUID();
  await db.query("INSERT INTO users (id, email, password_hash) VALUES ($1, 'member@acme.test', 'x')", [user]);
  await db.query("INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, 'member')", [org.id, user]);
  return { db, org: org.id, user };
}

test("a connector with no connection is skipped and named, and the turn goes on (P14.1 D5)", async () => {
  const t = await setup();
  const plan = await planTools(t.db, SETTINGS, t.org, t.user, false);
  assert.deepEqual(about("firecrawl", plan), { planned: [], notices: ["firecrawl: skipped, no connection"] });
});

test("a connector the service has not enabled is skipped with that reason (P14.1 D5)", async () => {
  const t = await setup();
  await saveToolConnection(t.db, t.org, null, { connector: "firecrawl", account: "", sealed: seal(KEY, "org-key") });
  const plan = await planTools(t.db, NOTHING_ENABLED, t.org, t.user, false);
  assert.deepEqual(about("firecrawl", plan), { planned: [], notices: ["firecrawl: skipped, not enabled on this service"] });
});

test("the sender's own connection comes before the org's, and a shared sandbox uses the org's only (D4, L6)", async () => {
  const t = await setup();
  await saveToolConnection(t.db, t.org, null, { connector: "firecrawl", account: "", sealed: seal(KEY, "org-key") });
  await saveToolConnection(t.db, t.org, t.user, { connector: "firecrawl", account: "", sealed: seal(KEY, "mine") });
  const mine = await planTools(t.db, SETTINGS, t.org, t.user, false);
  assert.equal(mine.planned[0]!.connection.user_id, t.user);
  assert.deepEqual(about("firecrawl", mine).notices, ["firecrawl: connected, 1 more skipped (one key per turn)"]);
  const shared = await planTools(t.db, SETTINGS, t.org, t.user, true);
  assert.equal(shared.planned[0]!.connection.user_id, null);
  assert.equal(shared.planned[0]!.address, "https://agentbase-firecrawl.test");
});

test("every connector the person can use is wired in, by its defaults (P14.1 D5, P17.1 D2)", async () => {
  const t = await setup();
  await saveToolConnection(t.db, t.org, null, { connector: "firecrawl", account: "", sealed: seal(KEY, "org-key") });
  const defaults = await planTools(t.db, SETTINGS, t.org, t.user, false);
  assert.deepEqual(defaults.planned.map((p) => p.name), ["firecrawl"]);
  assert.deepEqual(defaults.notices, ["firecrawl: connected", "github: skipped, no connection", "mcp: skipped, not enabled on this service"]);
});

test("GitHub: the default wildcard takes the first connection with repositories (D6, D13)", async () => {
  const t = await setup();
  const web = { id: 1, full_name: "acme/web" }, api = { id: 2, full_name: "acme/api" }, other = { id: 3, full_name: "other/lib" };
  await saveToolConnection(t.db, t.org, null, { connector: "github", account: "acme", details: { installation_id: 10, repositories: [web] } });
  await saveToolConnection(t.db, t.org, null, { connector: "github", account: "other", details: { installation_id: 11, repositories: [other, api] } });

  const wild = await planTools(t.db, SETTINGS, t.org, t.user, false);
  assert.deepEqual(wild.planned[0]!.scope, { repositories: [web], access: "read" });
  assert.deepEqual(about("github", wild).notices, ["github: connected (read), 1 more skipped (one installation per turn)"]);

});

test("the environment holds the placeholder and gateway addresses, and nothing that could be spent (L1, D7, D8)", async () => {
  const t = await setup();
  await saveToolConnection(t.db, t.org, null, { connector: "github", account: "acme", details: { installation_id: 10, repositories: [{ id: 1, full_name: "acme/web" }] } });
  const { planned: [tool] } = await planTools(t.db, SETTINGS, t.org, t.user, false);
  const placeholder = "abm_" + "x".repeat(43);
  const env = toolEnv(tool!, placeholder);
  assert.equal(env.GH_HOST, "agentbase-github.test");
  assert.equal(env.GH_ENTERPRISE_TOKEN, placeholder);
  assert.equal(env.GIT_CONFIG_KEY_0, "url.https://agentbase-github.test/.insteadOf");
  assert.equal(env.GIT_CONFIG_VALUE_0, "https://github.com/");
  assert.equal(env.GIT_CONFIG_VALUE_1, `Authorization: Basic ${Buffer.from(`x-access-token:${placeholder}`).toString("base64")}`);
  assert.equal(env.GIT_AUTHOR_NAME, "agentbase-test[bot]");
  assert.equal(env.GIT_AUTHOR_EMAIL, "99+agentbase-test[bot]@users.noreply.github.com");
  assert.ok(!Object.values(env).some((v) => /ghs_|ghu_|fc-/.test(v)));
});

test("a turn takes the GitHub connection's own access: a write connection gives a write token, a read one a read token (P17.1 D2)", async () => {
  const t = await setup();
  const web = { id: 1, full_name: "acme/web" };
  await saveToolConnection(t.db, t.org, null, { connector: "github", account: "acme", details: { installation_id: 10, repositories: [web] }, access: "write" });
  const writable = await planTools(t.db, SETTINGS, t.org, t.user, false);
  assert.equal((writable.planned[0]?.scope as { access: string } | undefined)?.access, "write");
  assert.ok(writable.notices.includes("github: connected (write)"), writable.notices.join(" | "));
});

test("a read-only GitHub connection gives a read token (P17.1 D2)", async () => {
  const t = await setup();
  await saveToolConnection(t.db, t.org, null, { connector: "github", account: "acme", details: { installation_id: 10, repositories: [{ id: 1, full_name: "acme/web" }] } });
  const reads = await planTools(t.db, SETTINGS, t.org, t.user, false);
  assert.equal((reads.planned[0]?.scope as { access: string } | undefined)?.access, "read");
});

// P15.1 G1, G2, G4, D3, D6: an MCP server is wired into every turn of its person or org, and the harness is told only the gateway address and a placeholder.
const MCP_GATEWAY = "https://agentbase-mcp.test";
const MCP_SETTINGS: ToolSettings = { env: { AGENTBASE_MCP_URL: MCP_GATEWAY } };
const MCP_HOST = "mcp.example.test";
const MCP_SERVER = { url: `https://${MCP_HOST}/mcp`, header: { name: "X-Api-Key", value: "sk-live-SECRET-42" } };

test("every usable MCP server is wired into the turn, each with its own placeholder; a shared sandbox takes the org's only (G1, D3, L6)", async () => {
  const t = await setup();
  await saveToolConnection(t.db, t.org, null, { connector: "mcp", account: "docs", sealed: seal(KEY, JSON.stringify(MCP_SERVER)), details: { host: MCP_HOST } });
  await saveToolConnection(t.db, t.org, t.user, { connector: "mcp", account: "mine", sealed: seal(KEY, JSON.stringify(MCP_SERVER)), details: { host: MCP_HOST } });
  const plan = await planTools(t.db, MCP_SETTINGS, t.org, t.user, false);
  assert.deepEqual(plan.planned.map((p) => p.connection.account).sort(), ["docs", "mine"]);
  assert.deepEqual(about("mcp", plan).notices, ["mcp: connected, 2 servers"]);
  const shared = await planTools(t.db, MCP_SETTINGS, t.org, t.user, true);
  assert.deepEqual(shared.planned.map((p) => p.connection.account), ["docs"]);
});

test("the harness is given each server's gateway address and placeholder, and never the upstream or its header (G2, L1)", async () => {
  const t = await setup();
  await saveToolConnection(t.db, t.org, null, { connector: "mcp", account: "docs", sealed: seal(KEY, JSON.stringify(MCP_SERVER)), details: { host: MCP_HOST } });
  const { planned } = await planTools(t.db, MCP_SETTINGS, t.org, t.user, false);
  const placeholder = "abm_" + "y".repeat(43);
  const servers = planned.flatMap((tool) => toolServers(tool, placeholder));
  assert.equal(servers.length, 1);
  assert.equal(servers[0]!.url, `${MCP_GATEWAY}/mcp/${planned[0]!.connection.id}`);
  assert.deepEqual(servers[0]!.headers, { Authorization: `Bearer ${placeholder}` });
  assert.ok(!planned.some((tool) => Object.values(toolEnv(tool, placeholder)).some((v) => v.includes(MCP_HOST) || v.includes("sk-live"))));

  // What the Claude Code harness is handed for the turn: the servers, their allow rules, and nothing of the upstream.
  const spec = HarnessSpec.parse({ run: { harness: "claude-code", model: { id: "claude-test" } }, instructions: [], mcp_servers: [], permissions: { allow: [], deny: [] } });
  const command = claudeCode.command(withServers(spec, servers), { mode: "turn", prompt: "hello", resumeId: null });
  assert.ok(command.includes(`${MCP_GATEWAY}/mcp/${planned[0]!.connection.id}`));
  assert.ok(command.includes(`Bearer ${placeholder}`));
  assert.ok(command.includes(`mcp__${servers[0]!.name}`), "the server's tools are allowed");
  assert.ok(!command.includes(MCP_HOST) && !command.includes("sk-live"), "the upstream address and its header value are not in the command");
});

test("a missing, broken or not-enabled MCP server is skipped with a notice, and the planner goes on (G4)", async () => {
  const t = await setup();
  assert.deepEqual(about("mcp", await planTools(t.db, MCP_SETTINGS, t.org, t.user, false)), { planned: [], notices: ["mcp: skipped, no connection"] });
  const id = await saveToolConnection(t.db, t.org, null, { connector: "mcp", account: "docs", sealed: seal(KEY, JSON.stringify(MCP_SERVER)), details: { host: MCP_HOST } });
  await breakToolConnection(t.db, id, "the MCP server refused the connection's token (401)");
  assert.deepEqual(about("mcp", await planTools(t.db, MCP_SETTINGS, t.org, t.user, false)), { planned: [], notices: ["mcp: skipped, no connection"] });
  assert.deepEqual(about("mcp", await planTools(t.db, NOTHING_ENABLED, t.org, t.user, false)), { planned: [], notices: ["mcp: skipped, not enabled on this service"] });
});
