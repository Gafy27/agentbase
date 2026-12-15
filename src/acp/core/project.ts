// Project resolution from the client's absolute cwd (design 4.3). Resolving never refuses a folder: a folder with no repository, or a
// repository with no commit, starts with an empty workspace, and a repository with uncommitted changes starts from its last commit. What
// the session gets is said in notices. Git runs on this computer.

import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { relative } from "node:path";
import { Protocol } from "../../config.ts";
import { RepoUrl } from "../../session/workspace.ts";

const ORIGIN = "origin";

/**
 * Where the sandbox gets the project. A commit on origin is cloned from origin. Any other commit is sent as a git bundle of HEAD, so a folder
 * with no remote, or with unpushed commits, works too. No repository, or no commit yet, is an empty workspace. Uncommitted files never leave
 * this computer.
 */
export type Source = { repo: string } | { bundle: string; base_sha: string } | Record<never, never>;

const EMPTY: Source = {};

export interface ProjectInfo {
  /** The repository's top folder on this computer, for relative links; the cwd itself when it is in no repository. */
  root: string;
  source: Source;
  /** The cwd relative to the root; empty at the root. */
  subdir: string;
  /** What the client is told about the session's project, one line each. Empty when the project is exactly what the folder holds. */
  notices: string[];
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

/** The top folder of the repository a path is in, or undefined when it is in none. */
export const repoRootOf = (cwd: string): Promise<string | undefined> =>
  git(cwd, ["rev-parse", "--show-toplevel"]).then(
    (out) => out.trim(),
    () => undefined,
  );

/** The commit HEAD points at, or undefined when the repository has no commit yet. */
const headOf = (root: string): Promise<string | undefined> =>
  git(root, ["rev-parse", "--verify", "--quiet", "HEAD"]).then(
    (out) => out.trim(),
    () => undefined,
  );

/** The number of tracked files with uncommitted changes. Untracked files are never sent, so they are not counted. */
const uncommittedCount = async (root: string): Promise<number> =>
  (await git(root, ["status", "--porcelain", "--untracked-files=no"])).split("\n").filter((line) => line !== "").length;

export async function resolveProject(cwd: string): Promise<ProjectInfo> {
  const root = await repoRootOf(cwd);
  if (root === undefined) {
    return { root: cwd, source: EMPTY, subdir: "", notices: [`"${cwd}" is not in a git repository, so this session starts with an empty workspace.`] };
  }
  const subdir = relative(root, await realpath(cwd));
  const base_sha = await headOf(root);
  if (base_sha === undefined) {
    return { root, source: EMPTY, subdir, notices: ["This repository has no commits yet, so this session starts with an empty workspace."] };
  }
  const changed = await uncommittedCount(root);
  const repo = await originOf(root);
  const source: Source =
    repo !== undefined && (await onOrigin(root, base_sha))
      ? { repo }
      : { bundle: (await gitBytes(root, ["bundle", "create", "-", "HEAD"])).toString("base64"), base_sha };
  const notices = changed === 0 ? [] : [`${changed} uncommitted file(s) in this folder are not in the sandbox, which has the last commit. Commit them to send them.`];
  return { root, source, subdir, notices };
}
