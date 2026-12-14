// The config an agent's session starts from (the agent's templates folder). It goes into the session's config dir, and only when the file is
// absent: a later start keeps what the session already has. The config dir is the agent's one state dir, so the seed goes there and not into $HOME.

import { readdirSync, readFileSync } from "node:fs";
import { quote } from "../sandbox/shell.ts";

/** The shell command that seeds each template file into `dir` (a shell word, so `$HOME` expands), where the file is not there yet. */
export function seedCommand(templates: URL | undefined, dir: string): string | undefined {
  if (!templates) return undefined;
  return readdirSync(templates)
    .map((name) => {
      const file = `${dir}/${name}`;
      const content = Buffer.from(readFileSync(new URL(name, templates))).toString("base64");
      return `[ -e ${file} ] || { mkdir -p ${dir} && printf %s ${quote(content)} | base64 -d > ${file}; }`;
    })
    .join(" && ");
}
