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

export interface ProjectInfo {
  /** The repository's top folder on this computer, for relative links. */
  root: string;
  /** The origin, as an https or ssh URL the sandbox can clone. */
  repo: string;
  base_sha: string;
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

export async function resolveProject(cwd: string): Promise<ProjectInfo> {
  const root = await git(cwd, ["rev-parse", "--show-toplevel"]).then(
    (out) => out.trim(),
    () => {
      throw failure(Cause.enum.not_in_repo, cwd);
    },
  );
  const remote = await git(root, ["remote", "get-url", ORIGIN]).then(
    (out) => out.trim(),
    () => {
      throw failure(Cause.enum.no_origin);
    },
  );
  const repo = normalizeOrigin(remote);
  if (repo === undefined) throw failure(Cause.enum.bad_origin);

  const base_sha = (await git(root, ["rev-parse", "HEAD"])).trim();
  const onOrigin = (await git(root, ["branch", "-r", "--contains", base_sha])).split("\n").some((ref) => ref.trim().startsWith(`${ORIGIN}/`));
  if (!onOrigin) throw failure(Cause.enum.not_pushed, (await git(root, ["rev-parse", "--short", "HEAD"])).trim());

  const changed = (await git(root, ["status", "--porcelain"])).split("\n").filter((line) => line !== "").length;
  if (changed > 0) throw failure(Cause.enum.dirty, String(changed));

  return { root, repo, base_sha, subdir: relative(root, await realpath(cwd)) };
}
