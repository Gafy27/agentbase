// The working directory of an agent session on a sandbox (P21). With a repo, the sandbox keeps one clone of it, and each session
// gets its own git worktree on its own branch, so sessions on one machine do not edit the same files. Without a repo, a session gets an
// empty directory. The shell command returned here runs in the sandbox before the session's login is placed and the agent starts.

import { createHash } from "node:crypto";
import { z } from "zod";
import { sessionRoot, sessionWorkdir } from "../agents/paths.ts";
import { quote } from "../sandbox/adapter.ts";

/** A git URL the sandbox may clone: https, ssh or git@host:path. The URL goes into a shell, so anything else is refused. */
export const RepoUrl = z.string().max(300).regex(/^(https:\/\/|ssh:\/\/|git@)[A-Za-z0-9._~:/@+-]+$/, "must be an https, ssh or git@ URL");

/** Where the sandbox keeps the clone of one repo: a hash of its URL, so two URLs never share a directory. */
const cloneDir = (repo: string) => `"$HOME/.agentbase/repos/${createHash("sha256").update(repo).digest("hex").slice(0, 16)}"`;

/** Each chunk of a bundle's base64 text is sent in its own command, so no single command is long (a shell argument has a size limit). */
const UPLOAD_CHUNK = 60_000;

/** Where a session's bundle is in the sandbox, once it is uploaded. */
export const bundlePath = (id: string) => `${sessionRoot(id)}/repo.bundle`;

/**
 * The commands that put a file into the sandbox at `path` from its base64 text, one command per chunk, and then decode it. They run one by
 * one, so a file of any size goes through the same single-command interface as the login (src/agents/files.ts).
 */
export function fileUpload(path: string, base64: string): string[] {
  const part = `${path}.b64`;
  const chunks = base64.match(new RegExp(`.{1,${UPLOAD_CHUNK}}`, "g")) ?? [];
  return [
    `mkdir -p "$(dirname ${path})" && : > ${part}`,
    ...chunks.map((chunk) => `printf %s ${quote(chunk)} >> ${part}`),
    `base64 -d ${part} > ${path} && rm ${part}`,
  ];
}

export function bundleUpload(id: string, base64: string): string[] {
  return fileUpload(bundlePath(id), base64);
}

/** Where a session's patch of uncommitted changes is in the sandbox, once it is uploaded. It is kept, so a later turn uploads nothing. */
export const patchPath = (id: string) => `${sessionRoot(id)}/work.patch`;

export function patchUpload(id: string, base64: string): string[] {
  return fileUpload(patchPath(id), base64);
}

/**
 * The command that applies a session's patch to its working directory, once: a marker file, kept with the session, records that it did. A
 * patch that does not apply fails the command, so the turn fails with git's own message rather than running on a tree it was not given.
 */
export function patchApplyCommand(id: string): string {
  const marker = `${sessionRoot(id)}/patch.applied`;
  return `test -f ${marker} || (git -C ${sessionWorkdir(id)} apply --binary ${patchPath(id)} && touch ${marker})`;
}

/** The shell command that makes the session's working directory from an uploaded bundle: a branch at the bundle's commit. */
export function bundleWorkspaceCommand(id: string, base_sha: string): string {
  const work = sessionWorkdir(id);
  return `if [ ! -d ${work} ]; then git clone --quiet --no-checkout ${bundlePath(id)} ${work} && git -C ${work} checkout --quiet -b agentbase/${id} ${quote(base_sha)}; fi`;
}

/** The shell command that makes the session's working directory: a worktree of the repo's latest default branch, or an empty directory. */
export function workspaceCommand(id: string, repo: string | null): string {
  const work = sessionWorkdir(id);
  if (repo === null) return `mkdir -p ${work}`;
  const clone = cloneDir(repo);
  return [
    `mkdir -p "$HOME/.agentbase/repos"`,
    `if [ ! -d ${clone} ]; then git clone --quiet ${quote(repo)} ${clone}; fi`,
    `git -C ${clone} fetch --quiet origin`,
    `if [ ! -d ${work} ]; then git -C ${clone} worktree add --quiet -b agentbase/${id} ${work} origin/HEAD; fi`,
  ].join(" && ");
}
