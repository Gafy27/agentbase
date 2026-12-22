// The seed's shell command, from the template files already read. A leaf module: it imports no Node built-in, so the Worker can use it
// (src/agents/seed.ts reads the templates from disk and calls this).

import { quote } from "../sandbox/shell.ts";

/** One template file: its name in the templates folder, and its bytes. */
export interface SeedFile {
  name: string;
  content: Uint8Array;
}

/**
 * The shell command that seeds each template file into `dir` (a shell word, so `$HOME` expands), where the file is not there yet. An empty
 * list gives an empty command, as the disk version does for an empty folder.
 */
export function seedCommandOf(files: readonly SeedFile[], dir: string): string {
  return files
    .map(({ name, content }) => {
      const file = `${dir}/${name}`;
      const encoded = Buffer.from(content).toString("base64");
      return `[ -e ${file} ] || { mkdir -p ${dir} && printf %s ${quote(encoded)} | base64 -d > ${file}; }`;
    })
    .join(" && ");
}
