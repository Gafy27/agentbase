// Small helpers for reading a command's arguments and printing rows. Shared by the command table and the server commands.

import { CliError } from "./config.ts";

/** A required argument, or a usage error that names it. */
export const need = (value: string | undefined, name: string): string => {
  if (value === undefined) throw new CliError(`missing ${name}`);
  return value;
};

/** A flag's value, as in `--cpu 2`, or undefined. */
export const flag = (args: string[], name: string) => { const at = args.indexOf(name); return at >= 0 ? args[at + 1] : undefined; };

/** One printed row: each cell padded to a column. */
export const columns = (cells: (string | number | null)[]) => cells.map((c) => String(c ?? "-").padEnd(26)).join("").trimEnd();
