// P21: a session's working directory. The shell command is run for real against a local repo in a throwaway HOME.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { RepoUrl, workspaceCommand } from "./workspace.ts";

test("a repo URL must be https, ssh or git@; anything that could end a shell word is refused (P21)", () => {
  assert.ok(RepoUrl.safeParse("https://example.com/team/app.git").success);
  assert.ok(RepoUrl.safeParse("git@example.com:team/app.git").success);
  assert.ok(!RepoUrl.safeParse("file:///etc").success);
  assert.ok(!RepoUrl.safeParse("https://x.com/a;rm -rf ~").success);
  assert.ok(!RepoUrl.safeParse("https://x.com/a$(id)").success);
});

test("with no repo, a session gets an empty directory of its own (P21)", (t) => {
  const home = mkdtempSync(join(tmpdir(), "agentbase-ws-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  execFileSync("sh", ["-c", workspaceCommand("0b6f2c1e-2d4a-4c55-9a0e-6f1f2a3b4c5d", null)], { env: { ...process.env, HOME: home } });
  assert.ok(existsSync(join(home, ".agentbase/sessions/0b6f2c1e-2d4a-4c55-9a0e-6f1f2a3b4c5d/home/work")));
});

test("with a repo, each session gets its own worktree on its own branch, and the clone is kept once (P21)", (t) => {
  const home = mkdtempSync(join(tmpdir(), "agentbase-ws-"));
  const origin = mkdtempSync(join(tmpdir(), "agentbase-origin-"));
  t.after(() => { rmSync(home, { recursive: true, force: true }); rmSync(origin, { recursive: true, force: true }); });
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" }, encoding: "utf8" });
  git(origin, "init", "-q", "-b", "main");
  execFileSync("sh", ["-c", "echo hi > README && git add README && git commit -q -m init"], { cwd: origin, env: process.env });
  const run = (id: string) => execFileSync("sh", ["-c", workspaceCommand(id, origin)], { env: { ...process.env, HOME: home } });

  const a = "11111111-1111-4111-8111-111111111111";
  const b = "22222222-2222-4222-8222-222222222222";
  run(a);
  run(b);
  run(a); // a second run for the same session changes nothing

  const work = (id: string) => join(home, `.agentbase/sessions/${id}/home/work`);
  assert.ok(existsSync(join(work(a), "README")) && existsSync(join(work(b), "README")));
  assert.match(git(work(a), "rev-parse", "--abbrev-ref", "HEAD"), new RegExp(`agentbase/${a}`));
  assert.match(git(work(b), "rev-parse", "--abbrev-ref", "HEAD"), new RegExp(`agentbase/${b}`));
  assert.equal(readdirSync(join(home, ".agentbase/repos")).length, 1, "one clone, shared by both sessions");
});
