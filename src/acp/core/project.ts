// Project resolution from the client's absolute cwd (design 4.3). The project is a git repository; only pushed work is sent, so each
// refusal names what to do. Git runs on this computer.

import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { relative } from "node:path";
import { Cause } from "../../agent/failures.ts";
import { Protocol } from "../../config.ts";
import { RepoUrl } from "../../session/workspace.ts";
import { failure } from "../failures.ts";

const ORIGIN = "origin";

/**
 * Where the sandbox gets the project. A commit on origin is cloned from origin. Any other commit is sent as a git bundle of HEAD, so a folder
 * with no remote, or with unpushed commits, works too. Uncommitted files never leave this computer.
 */
export type Source = { repo: string } | { bundle: string; base_sha: string };

export interface ProjectInfo {
  /** The repository's top folder on this computer, for relative links. */
  root: string;
  source: Source;
  /** The cwd relative to the root; empty at the root. */
  subdir: string;
}

/**
 * Makes the origin a URL the sandbox can clone: `git@host:path` becomes `https://host/path`. A URL that carries a user name or password
 * is refused, since it would be sent to the server.
 */
export function normalizeOrigin(remote: string): string | undefined {
  const scp = /^git@(?<host>[^:/]+):(?<path>.+)$/.exec(remote.trim())?.groups;
  const url = scp ? `${Protocol.httpsBase}${scp.host}/${scp.path}` : remote.trim();
  if (/^https:\/\/[^/]*@/.test(url)) return undefined;
  return RepoUrl.safeParse(url).success ? url : undefined;
}

const git = (cwd: string, args: string[]): Promise<string> =>
  new Promise((resolve, reject) => execFile("git", ["-C", cwd, ...args], { encoding: "utf8" }, (err, stdout) => (err ? reject(err) : resolve(stdout))));

/** The same as `git`, with stdout as bytes: a bundle is binary. */
const gitBytes = (cwd: string, args: string[]): Promise<Buffer> =>
  new Promise((resolve, reject) =>
    execFile("git", ["-C", cwd, ...args], { encoding: "buffer", maxBuffer: Infinity }, (err, stdout) => (err ? reject(err) : resolve(stdout))));

/** The origin as the sandbox can clone it, or undefined when there is none or it is not a URL the sandbox can clone. */
const originOf = (root: string): Promise<string | undefined> =>
  git(root, ["remote", "get-url", ORIGIN]).then(
    (out) => normalizeOrigin(out),
    () => undefined,
  );

/** Whether the commit is on origin. Only then can the sandbox clone it from there. */
const onOrigin = async (root: string, sha: string): Promise<boolean> =>
  (await git(root, ["branch", "-r", "--contains", sha])).split("\n").some((ref) => ref.trim().startsWith(`${ORIGIN}/`));

export async function resolveProject(cwd: string): Promise<ProjectInfo> {
  const root = await git(cwd, ["rev-parse", "--show-toplevel"]).then(
    (out) => out.trim(),
    () => {
      throw failure(Cause.enum.not_in_repo, cwd);
    },
  );
  // Only changes to tracked files count: the sandbox gets HEAD, and untracked files are never sent, so they do not block a session.
  const changed = (await git(root, ["status", "--porcelain", "--untracked-files=no"])).split("\n").filter((line) => line !== "").length;
  if (changed > 0) throw failure(Cause.enum.dirty, String(changed));

  const base_sha = (await git(root, ["rev-parse", "HEAD"])).trim();
  const repo = await originOf(root);
  const source: Source =
    repo !== undefined && (await onOrigin(root, base_sha))
      ? { repo }
      : { bundle: (await gitBytes(root, ["bundle", "create", "-", "HEAD"])).toString("base64"), base_sha };
  return { root, source, subdir: relative(root, await realpath(cwd)) };
}
