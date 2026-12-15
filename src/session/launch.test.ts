import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { nativeDir } from "../agents/paths.ts";
import { Config } from "../config.ts";
import { seal } from "../credentials/vault.ts";
import { createMachine, saveToolConnection } from "../storage/store.ts";
import { tempDb } from "../test-db.ts";
import { envFile, LaunchInput, planLaunch, type LaunchPlan } from "./launch.ts";
import { codex } from "../agents/codex/index.ts";
import { HarnessSpec } from "../agents/agent.ts";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

const KEY = randomBytes(32);
const SANDBOX = { provider: "e2b", cpu: 2, memory_gib: 4, timeout_minutes: 10, image: null, connection: null } as const;
const tools = { env: Config.parse({}).connectors };

/** One user and one machine in a temporary SQLite file, removed when the test ends. */
function setup(t: { after: (fn: () => void) => void }) {
  const db = tempDb();
  t.after(db.close);
  const { user } = db;
  const machine = createMachine(db, user, "dev", SANDBOX).machine.id;
  const input = LaunchInput.parse({ user, machine, session: randomUUID(), agent: "claude-code", model: "claude-sonnet-5-5", config_dir: nativeDir("claude") });
  return { db, user, machine, input };
}

test("with no connections, every connector is named as skipped and none is wired (P18.1 L1)", async (t) => {
  const { db, input } = setup(t);
  const plan = await planLaunch(db, { tools, secret: KEY }, input);
  assert.deepEqual(plan.env, {});
  assert.deepEqual(plan.spec.mcp_servers, []);
  assert.ok(plan.notices.some((n) => n.startsWith("firecrawl: skipped")));
});

test("a connection is wired as a placeholder bound to the machine, and its tool is allowed (P18.1 L1, P19.2 D1)", async (t) => {
  const { db, user, input } = setup(t);
  saveToolConnection(db, user, { connector: "firecrawl", account: "", sealed: seal(KEY, "fc-test-key") });
  const plan = await planLaunch(db, { tools, secret: KEY }, input);
  const values = Object.values(plan.env);
  assert.ok(values.some((v) => /^agb_[A-Za-z0-9_-]{43}$/.test(v)), "the environment carries a placeholder, never the key");
  assert.ok(!values.includes("fc-test-key"));
  assert.ok(plan.notices.includes("firecrawl: connected, 1 key"));
});

test("a Bitbucket key goes to the sandbox itself, never a placeholder or the gateway (direct credential)", async (t) => {
  const { db, user, input } = setup(t);
  saveToolConnection(db, user, { connector: "bitbucket", account: "", sealed: seal(KEY, "bb-test-key") });
  const plan = await planLaunch(db, { tools, secret: KEY }, input);
  assert.equal(plan.env.BITBUCKET_API_KEY, "bb-test-key");
  assert.equal(plan.env.BITBUCKET_API_URL, Config.parse({}).connectors.AGENTBASE_BITBUCKET_API);
  assert.ok(!Object.values(plan.env).some((v) => /^agb_/.test(v)), "no placeholder for a direct connector");
  // Bitbucket is also a git provider: the helper answers for bitbucket.org with x-token-auth.
  assert.ok(plan.files.some((f) => f.path.endsWith("bitbucket.json") && f.content.includes("bb-test-key")));
  assert.ok(Object.values(plan.env).some((v) => String(v).includes("bitbucket.org")));
});

test("a GitHub connection with no token (an App install) is skipped, and a token connection beside it is used", async (t) => {
  const { db, user, input } = setup(t);
  saveToolConnection(db, user, { connector: "github", account: "old-app", details: { installation_id: 1 } });
  const skipped = await planLaunch(db, { tools, secret: KEY }, input);
  assert.ok(skipped.notices.includes("github: skipped, old-app has no key; connect it again"));
  saveToolConnection(db, user, { connector: "github", account: "", sealed: seal(KEY, "ghp_test") });
  const plan = await planLaunch(db, { tools, secret: KEY }, input);
  assert.ok(plan.files.some((f) => f.content.includes("ghp_test")));
});

test("GitHub and GitLab tokens share one helper and both hosts appear in the launch plan", async (t) => {
  const { db, user, input } = setup(t);
  saveToolConnection(db, user, { connector: "github", account: "", sealed: seal(KEY, "ghp_both") });
  saveToolConnection(db, user, {
    connector: "gitlab", account: "gitlab.com", sealed: seal(KEY, "glpat_both"),
    details: { provider: "gitlab", base_url: "https://gitlab.com" },
  });
  const plan = await planLaunch(db, { tools, secret: KEY }, input);
  assert.ok(plan.files.some((f) => f.content.includes("ghp_both")));
  assert.ok(plan.files.some((f) => f.content.includes("glpat_both")));
  assert.ok(Object.values(plan.env).some((v) => String(v).includes("github.com")));
  assert.ok(Object.values(plan.env).some((v) => String(v).includes("gitlab.com")));
  assert.equal(plan.files.filter((f) => f.path.endsWith("git-credential-agentbase")).length, 1);
  assert.ok(plan.path.includes("/tmp/agentbase/bin"));
  assert.ok(plan.files.some((f) => f.path === "/tmp/agentbase/bin/gh"));
  assert.match(envFile(plan), /PATH=.*\/tmp\/agentbase\/bin/);
});

test("with no Bitbucket key, the connector is skipped and named", async (t) => {
  const { db, input } = setup(t);
  const plan = await planLaunch(db, { tools, secret: KEY }, input);
  assert.ok(plan.notices.some((n) => n.startsWith("bitbucket: skipped")));
});

test("a connector's variable reaches the agent from the env file, and the typed command carries no value (codex writes its instructions first)", () => {
  const spec = HarnessSpec.parse({
    run: { agent: "codex", model: { id: "gpt-6.1-terra" } },
    instructions: [{ content: { text: "be brief" } }],
    mcp_servers: [],
    permissions: { allow: [], deny: [] },
  });
  const secret = "placeholder-for-the-session";
  const plan: LaunchPlan = { env: { GH_TOKEN: secret }, spec, files: [], path: [], systemFiles: [], notices: [] };
  const command = codex.command(plan.spec, { mode: "interactive", harnessSession: { id: "s-1", resume: false }, configDir: '"$HOME/.agentbase/sessions/s-1/codex"' });
  assert.ok(!command.includes(secret), "the value is not in the typed command");
  // A stub codex prints the variable it sees, so the check runs the real env file and the real command.
  const dir = mkdtempSync(join(tmpdir(), "launch-env-"));
  writeFileSync(join(dir, "codex"), '#!/bin/sh\nprintf "%s" "$GH_TOKEN"\n');
  chmodSync(join(dir, "codex"), 0o755);
  const out = execFileSync("sh", ["-c", `${envFile(plan)}${command}`], { env: { PATH: `${dir}:${process.env.PATH}`, HOME: dir }, encoding: "utf8" });
  assert.equal(out, secret);
});
