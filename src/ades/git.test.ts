// ADE git credentials: sealed forge tokens (GitHub, GitLab, Bitbucket) reach T3's agents (user gitconfig + ~/.local/bin/gh), not only agentbase Claude sessions.

import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { seal } from "../credentials/vault.ts";
import { saveToolConnection } from "../storage/store.ts";
import { tempDb } from "../test-db.ts";
import { ADE_GIT_HELPER, adeGitUserScript, gitBindingsFor, syncAdeGit } from "./git.ts";
import { GIT_HELPER } from "../connectors/git/sandbox.ts";

const KEY = randomBytes(32);

test("gitBindingsFor opens each connected forge and skips connectors with no key", (t) => {
  const db = tempDb();
  t.after(db.close);
  assert.deepEqual(gitBindingsFor(db, KEY, db.user), []);
  saveToolConnection(db, db.user, { connector: "github", account: "", sealed: seal(KEY, "ghp_ade") });
  saveToolConnection(db, db.user, { connector: "gitlab", account: "old", details: { installation_id: 1 } }); // no sealed key
  const bindings = gitBindingsFor(db, KEY, db.user);
  assert.equal(bindings.length, 1);
  assert.equal(bindings[0]!.provider.id, "github");
  assert.equal(bindings[0]!.token, "ghp_ade");
});

test("ADE sync includes Bitbucket so T3 gets bitbucket.org credentials too", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "ade-bb-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const db = tempDb();
  t.after(db.close);
  saveToolConnection(db, db.user, { connector: "bitbucket", account: "", sealed: seal(KEY, "bb_ade_token") });
  const bindings = gitBindingsFor(db, KEY, db.user);
  assert.equal(bindings.length, 1);
  assert.equal(bindings[0]!.provider.id, "bitbucket");
  assert.deepEqual(bindings[0]!.provider.httpsCredential("x"), { username: "x-token-auth", password: "x" });

  const run = async (command: string) =>
    execFileSync("/bin/sh", ["-c", command], { env: { ...process.env, HOME: home }, encoding: "utf8" });
  const { placed } = await syncAdeGit(db, KEY, db.user, run);
  assert.deepEqual(placed, ["bitbucket"]);
  assert.match(readFileSync(join(home, ".agentbase", "gitconfig"), "utf8"), /bitbucket\.org/);
  t.after(() => rmSync("/tmp/agentbase", { recursive: true, force: true }));
});

test("adeGitUserScript writes the include target and copies gh onto ~/.local/bin", (t) => {
  const home = mkdtempSync(join(tmpdir(), "ade-git-home-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const helperDir = join(home, "tmp-bin");
  mkdirSync(helperDir, { recursive: true });
  writeFileSync(join(helperDir, "gh"), "#!/bin/sh\necho wrapped\n", { mode: 0o755 });
  chmodSync(join(helperDir, "gh"), 0o755);

  // Run the script with HOME and a rewritten helper dir by substituting paths in a local binding assembly.
  const db = tempDb();
  t.after(db.close);
  saveToolConnection(db, db.user, { connector: "github", account: "", sealed: seal(KEY, "ghp_x") });
  const bindings = gitBindingsFor(db, KEY, db.user);
  const script = adeGitUserScript(bindings)
    .replaceAll("/tmp/agentbase/bin", helperDir);
  execFileSync("/bin/sh", ["-c", script], { env: { ...process.env, HOME: home }, encoding: "utf8" });

  assert.ok(existsSync(join(home, ".agentbase", "gitconfig")));
  const cfg = readFileSync(join(home, ".agentbase", "gitconfig"), "utf8");
  assert.match(cfg, /github\.com/);
  assert.match(cfg, new RegExp(ADE_GIT_HELPER.replace(/\//g, "\\/")));
  assert.match(readFileSync(join(home, ".gitconfig"), "utf8"), /path = ~\/\.agentbase\/gitconfig/);
  assert.ok(existsSync(join(home, ".local", "bin", "gh")));
});

test("syncAdeGit places the helper, token cache, user gitconfig and gh; root placement is optional", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "ade-git-sync-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const db = tempDb();
  t.after(db.close);
  saveToolConnection(db, db.user, { connector: "github", account: "", sealed: seal(KEY, "ghp_sync") });

  const roots: string[] = [];
  const run = async (command: string) =>
    execFileSync("/bin/sh", ["-c", command], { env: { ...process.env, HOME: home }, encoding: "utf8" });
  const runAsRoot = async (command: string) => {
    roots.push(command);
    return "";
  };

  const { placed } = await syncAdeGit(db, KEY, db.user, run, runAsRoot);
  assert.deepEqual(placed, ["github"]);
  assert.ok(existsSync(GIT_HELPER), "helper is under /tmp/agentbase");
  assert.ok(existsSync(join(home, ".agentbase", "gitconfig")));
  assert.match(readFileSync(join(home, ".agentbase", "gitconfig"), "utf8"), /git-credential-agentbase/);
  assert.ok(existsSync(join(home, ".local", "bin", "gh")));
  assert.ok(roots.length > 0, "system files are offered to runAsRoot");
  t.after(() => rmSync("/tmp/agentbase", { recursive: true, force: true }));
});
