// `--pick`: lists the repositories the person's git connection can see, and returns the clone URL of the one they choose. The URL is then
// used as `--repo`, so the session gets its worktree of that repo's default branch, exactly as if it had been typed.

import { createInterface } from "node:readline/promises";
import { z } from "zod";
import { api } from "./api.ts";
import { CliError } from "./config.ts";

export const GitRepoView = z.object({ full_name: z.string(), clone_url: z.string(), default_branch: z.string(), private: z.boolean() });
export type GitRepoView = z.infer<typeof GitRepoView>;

/** The repos whose name contains `query`, without case. An empty query keeps them all. */
export function filterRepos(repos: GitRepoView[], query: string): GitRepoView[] {
  const needle = query.trim().toLowerCase();
  return needle === "" ? repos : repos.filter((r) => r.full_name.toLowerCase().includes(needle));
}

/**
 * Asks until one repo is picked: a number picks from the list shown, text narrows the list to names that contain it, `all` shows every
 * repo again, and an empty line cancels.
 */
export async function pickRepo(provider: string): Promise<string> {
  if (!process.stdin.isTTY) throw new CliError("--pick needs a terminal: pass --repo <url> instead");
  const repos = await api("GET", `/git/repos?provider=${encodeURIComponent(provider)}`, z.array(GitRepoView));
  if (repos.length === 0) throw new CliError(`no ${provider} repositories are visible to your connection`);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    let shown = repos;
    for (;;) {
      shown.forEach((r, i) => console.log(`  ${String(i + 1).padStart(3)}  ${r.full_name}${r.private ? "  (private)" : ""}`));
      const answer = (await rl.question(`pick a number, type part of a name to narrow, "all" to reset, Enter to cancel (${shown.length} of ${repos.length}): `)).trim();
      if (answer === "") throw new CliError("no repository picked");
      if (answer === "all") shown = repos;
      else if (/^\d+$/.test(answer)) {
        const chosen = shown[Number(answer) - 1];
        if (chosen) return chosen.clone_url;
        console.log(`no repository is numbered ${answer}`);
      } else {
        shown = filterRepos(repos, answer);
        if (shown.length === 0) {
          console.log(`no repository name contains "${answer}"`);
          shown = repos;
        }
      }
    }
  } finally {
    rl.close();
  }
}
