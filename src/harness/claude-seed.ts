// The Claude Code config a new session starts from (the template in claude-code/templates). It goes into the session's config dir,
// CLAUDE_CONFIG_DIR, and only when the file is absent: a later start keeps what the session already has. The config dir is the harness's
// one state dir, so the seed goes there and not into $HOME/.claude, which CLAUDE_CONFIG_DIR overrides.

import { readdirSync, readFileSync } from "node:fs";
import { quote } from "../sandbox/adapter.ts";

const TEMPLATE = new URL("./claude-code/templates/", import.meta.url);

/** The shell command that seeds each template file into `dir` (a shell word, so `$HOME` expands), where the file is not there yet. */
export function seedCommand(dir: string): string {
  return readdirSync(TEMPLATE)
    .map((name) => {
      const file = `${dir}/${name}`;
      const content = Buffer.from(readFileSync(new URL(name, TEMPLATE))).toString("base64");
      return `[ -e ${file} ] || { mkdir -p ${dir} && printf %s ${quote(content)} | base64 -d > ${file}; }`;
    })
    .join(" && ");
}
