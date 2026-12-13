// The working directory of a Claude Code session on a sandbox (P21). With a repo, the sandbox keeps one clone of it, and each session
// gets its own git worktree on its own branch, so sessions on one machine do not edit the same files. Without a repo, a session gets an
// empty directory. The shell command returned here runs in the sandbox before the session's login is placed and Claude Code starts.

import { createHash } from "node:crypto";
import { z } from "zod";
import { sessionWorkdir } from "../claude/native.ts";
import { quote } from "../sandbox/adapter.ts";

/** A git URL the sandbox may clone: https, ssh or git@host:path. The URL goes into a shell, so anything else is refused. */
export const RepoUrl = z.string().max(300).regex(/^(https:\/\/|ssh:\/\/|git@)[A-Za-z0-9._~:/@+-]+$/, "must be an https, ssh or git@ URL");

/** Where the sandbox keeps the clone of one repo: a hash of its URL, so two URLs never share a directory. */
const cloneDir = (repo: string) => `"$HOME/.agentbase/repos/${createHash("sha256").update(repo).digest("hex").slice(0, 16)}"`;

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
