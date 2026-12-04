#!/usr/bin/env node
// The `agentbase` command (P13.1 D10). A global install puts this file on the path, so it is the only entry: it runs the command
// table and prints a failure as its message, with no stack.

import { run } from "./main.ts";
import { describeError } from "./config.ts";

run(process.argv.slice(2)).catch((err: unknown) => {
  console.error(describeError(err));
  process.exitCode = 1;
});
