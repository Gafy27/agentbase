// The bundle path (src/session/workspace.ts) run for real: the upload commands and the clone command go through sh, as the sandbox runs them.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { bundleUpload, bundleWorkspaceCommand, workspaceCommand } from "./workspace.ts";

const git = (dir: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "-C", dir, ...args], { encoding: "utf8" }).trim();

/** Runs one command the way the sandbox does: in sh, with the sandbox's HOME. */
const sh = (home: string, command: string) => execFileSync("sh", ["-c", command], { env: { ...process.env, HOME: home }, stdio: "pipe" });

test("a bundle too big for one command is uploaded in chunks, and the session clones it at the bundled commit", (t) => {
  const root = mkdtempSync(join(tmpdir(), "agentbase-workspace-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  const home = join(root, "home");
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  // Random bytes do not compress, so the bundle's base64 is longer than one upload chunk.
  writeFileSync(join(repo, "big.bin"), randomBytes(150_000));
  git(repo, "add", "big.bin");
  git(repo, "commit", "-q", "-m", "big");
  const sha = git(repo, "rev-parse", "HEAD");
  const bundle = execFileSync("git", ["-C", repo, "bundle", "create", "-", "HEAD"]).toString("base64");

  const id = randomUUID();
  const upload = bundleUpload(id, bundle);
  assert.ok(upload.length > 3, "the bundle is sent in more than one command");
  for (const command of upload) sh(home, command);
  sh(home, bundleWorkspaceCommand(id, sha));

  const work = join(home, ".agentbase", "sessions", id, "home", "work");
  assert.equal(git(work, "rev-parse", "HEAD"), sha);
  assert.equal(git(work, "rev-parse", "--abbrev-ref", "HEAD"), `agentbase/${id}`);
  assert.deepEqual(readFileSync(join(work, "big.bin")), readFileSync(join(repo, "big.bin")));
});

test("a session cloned from origin keeps the origin command; a bundle session does not use it", () => {
  const id = randomUUID();
  assert.match(workspaceCommand(id, "https://github.com/acme/shop.git"), /git clone --quiet 'https:\/\/github\.com\/acme\/shop\.git'/);
  assert.doesNotMatch(bundleWorkspaceCommand(id, "a".repeat(40)), /github/);
});
