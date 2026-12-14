// Shell commands that move a login file into and out of a sandbox directory. The content goes as base64, so no quoting can break a command.

import { quote } from "../sandbox/shell.ts";

const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64");

/** One shell command that writes a 0600 file in `dir`. The umask is set first, so the file is never wider. `dir` is a shell word. */
export const placeFile = (dir: string, name: string, text: string) =>
  `(umask 077; mkdir -p ${dir} && printf %s ${quote(b64(text))} | base64 -d > ${dir}/${name} && chmod 600 ${dir}/${name})`;

/** The command that prints a file in `dir` after a run, when the agent may have refreshed it. Empty output when the sandbox has none. */
export const readBackFile = (dir: string, name: string) => `cat ${dir}/${name} 2>/dev/null || true`;
