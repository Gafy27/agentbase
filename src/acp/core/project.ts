// Project resolution from the client's absolute cwd (design 4.3). Resolving never refuses a folder: a folder with no repository, or a
// repository with no commit, starts with an empty workspace. A repository with uncommitted changes starts from its last commit, with the
// changes applied on top as a patch. What the session gets is said in notices. Git runs on this computer.

import { execFile } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { Protocol } from "../../config.ts";
import { findCredentialKinds } from "../../credentials/secret-scan.ts";
import { RepoUrl } from "../../session/workspace.ts";

const ORIGIN = "origin";

/**
 * Where the sandbox gets the project. A commit on origin is cloned from origin. Any other commit is sent as a git bundle of HEAD, so a folder
 * with no remote, or with unpushed commits, works too. No repository, or no commit yet, is an empty workspace. A repository with uncommitted
 * changes is always sent as a bundle, so the patch of those changes applies to the same commit.
 */
export type Source = { repo: string } | { bundle: string; base_sha: string } | Record<never, never>;

const EMPTY: Source = {};

export interface ProjectInfo {
  /** The repository's top folder on this computer, for relative links; the cwd itself when it is in no repository. */
  root: string;
  source: Source;
  /** The uncommitted changes as a git patch on `source`'s commit, base64. Absent when there are none, or when they are left out (notices). */
  patch?: string;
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

/** Runs git in `root` with its own index file, so the user's index is never touched. */
const gitWithIndex = (root: string, index: string, args: string[]): Promise<Buffer> =>
  new Promise((resolve, reject) =>
    execFile("git", ["-C", root, ...args], { encoding: "buffer", maxBuffer: Infinity, env: { ...process.env, GIT_INDEX_FILE: index } }, (err, stdout) =>
      err ? reject(err) : resolve(stdout)));

/** The paths `git add -A` would stage, as `add 'path'` lines from its dry run. */
const addable = async (root: string, index: string, excludes: string[]): Promise<string[]> =>
  (await gitWithIndex(root, index, ["add", "--dry-run", "-A", "--", ".", ...excludes]))
    .toString("utf8")
    .split("\n")
    .flatMap((line) => {
      const path = /^add '(.+)'$/.exec(line)?.[1];
      return path === undefined ? [] : [path];
    });

/** The working tree as a patch on HEAD: changed and new files, without ignored files or secret-named files. */
export async function workingTreePatch(root: string): Promise<{ patch: Buffer; left: string[] }> {
  const dir = await mkdtemp(join(tmpdir(), "agentbase-index-"));
  try {
    const index = join(dir, "index");
    await gitWithIndex(root, index, ["read-tree", "HEAD"]);
    const excludes = Protocol.secretFiles.map((glob) => `:(exclude,glob)**/${glob}`);
    const everything = await addable(root, index, []);
    const kept = await addable(root, index, excludes);
    const keptSet = new Set(kept);
    const left = everything.filter((path) => !keptSet.has(path));
    await gitWithIndex(root, index, ["add", "-A", "--", ".", ...excludes]);
    const patch = await gitWithIndex(root, index, ["diff", "--cached", "--binary", "HEAD"]);
    return { patch, left };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** A patch split into one section per file: the text of each section, and the path it changes. */
const sectionsOf = (patch: string): { path: string; text: string }[] =>
  patch
    .split(/(?=^diff --git )/m)
    .filter((text) => text !== "")
    .map((text) => ({ path: /^diff --git a\/(.+?) b\//.exec(text)?.[1] ?? "(unknown file)", text }));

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
  const notices: string[] = [];
  const changed = (await git(root, ["status", "--porcelain"])).split("\n").filter((line) => line !== "").length;
  let patch: string | undefined;
  if (changed > 0) {
    const tree = await workingTreePatch(root);
    if (tree.left.length > 0) notices.push(`Left out of the sandbox because their names are secrets: ${tree.left.join(", ")}.`);
    // A file whose change holds a credential is left out; the other files' changes still go. The notice names the file and the kind, never the value.
    const sections = sectionsOf(tree.patch.toString("utf8"));
    const held = sections.flatMap((section) => {
      const kinds = findCredentialKinds(section.text);
      return kinds.length === 0 ? [] : [`${section.path} (${kinds.join(", ")})`];
    });
    if (held.length > 0) notices.push(`Left out of the sandbox because their changes contain a secret: ${held.join("; ")}. Remove the secret, then start the thread again.`);
    const kept = sections.filter((section) => findCredentialKinds(section.text).length === 0).map((section) => section.text).join("");
    if (Buffer.byteLength(kept) > Protocol.maxPatchBytes) {
      notices.push(`The uncommitted changes are larger than ${Protocol.maxPatchBytes} bytes, so they are not in the sandbox, which has the last commit.`);
    } else if (kept !== "") {
      patch = Buffer.from(kept).toString("base64");
      notices.push("Your uncommitted changes are in the sandbox on top of the last commit.");
    }
  }
  const repo = await originOf(root);
  // With a patch, the sandbox gets the exact commit by bundle: the patch was made on it, and origin's branch may have moved on.
  const source: Source =
    repo !== undefined && patch === undefined && (await onOrigin(root, base_sha))
      ? { repo }
      : { bundle: (await gitBytes(root, ["bundle", "create", "-", "HEAD"])).toString("base64"), base_sha };
  return { root, source, subdir, notices, ...(patch === undefined ? {} : { patch }) };
}
