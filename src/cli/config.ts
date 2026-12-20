// Where the CLI finds its data directory and config.json, and how a failure is printed. Which server a command talks to is in servers.ts.

import { join } from "node:path";
import { z } from "zod";
import { Config } from "../config.ts";

/** A user-facing failure: printed as it is, with no stack. */
export class CliError extends Error {}

/** What a failure prints: a zod error as its reasons, any other error as its message, with no stack. */
export const describeError = (err: unknown): string =>
  err instanceof z.ZodError ? z.prettifyError(err) : err instanceof Error ? err.message : String(err);

export const configPath = () => join(Config.parse({}).dataDir, "config.json");
