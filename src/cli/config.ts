// Where the CLI finds the local API and its token (P20.2). It reads the same config.json that `init` wrote and the process reads.

import { existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { Config, loadConfig } from "../config.ts";

/** A user-facing failure: printed as it is, with no stack. */
export class CliError extends Error {}

/** What a failure prints: a zod error as its reasons, any other error as its message, with no stack. */
export const describeError = (err: unknown): string =>
  err instanceof z.ZodError ? z.prettifyError(err) : err instanceof Error ? err.message : String(err);

export const configPath = () => join(Config.parse({}).dataDir, "config.json");

/** The address and token for one call, and the config they came from. Without `init` there is no token, so nothing is sent. */
export function settings(): { url: string; token: string; config: Config } {
  const path = configPath();
  if (!existsSync(path)) throw new CliError(`no config at ${path}: run agentbase init`);
  const config = loadConfig(path);
  if (!config.token) throw new CliError(`${path} has no token: run agentbase init`);
  return { url: `http://${config.host}:${config.port}`, token: config.token, config };
}
