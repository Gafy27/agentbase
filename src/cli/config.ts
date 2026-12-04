// Where the CLI finds the API and which credential it sends (P4.1 D1). The address comes from the environment, then the config
// file. An organization API key in the environment wins over a person's token, so automation never runs as a person (P1.4 D6).

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { ApiKey } from "../storage/entities.ts";

/** A user-facing failure: printed as it is, with no stack. */
export class CliError extends Error {}

/** What a failure prints: a zod error as its reasons, any other error as its message, with no stack. */
export const describeError = (err: unknown): string =>
  err instanceof z.ZodError ? z.prettifyError(err) : err instanceof Error ? err.message : String(err);

const Env = z.object({ AGENTBASE_URL: z.url().optional(), AGENTBASE_API_KEY: ApiKey.optional() });

/** What `login` writes. Only the CLI token is kept on disk; an organization API key is never saved. */
export const ConfigFile = z.object({ url: z.url().optional(), token: z.string().min(1).optional() });
export type ConfigFile = z.infer<typeof ConfigFile>;

export const configPath = () => join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "agentbase", "config.json");

export function readConfig(): ConfigFile {
  const path = configPath();
  return existsSync(path) ? ConfigFile.parse(JSON.parse(readFileSync(path, "utf8"))) : {};
}

export function writeConfig(file: ConfigFile): void {
  const path = configPath();
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(file, null, 2), { mode: 0o600 });
  chmodSync(path, 0o600); // the mode applies only when the file is created, so set it again
}

const PackageFile = z.object({ agentbase: z.object({ url: z.url() }).optional() });

/**
 * The address the package was published for: `agentbase.url` in its package.json. An installed CLI carries it, so it needs no setup.
 * The repository's own package.json names none, so a run from source still needs an address from the environment or the config file.
 */
export const packagedUrl = (packageJson = new URL("../../package.json", import.meta.url)): string | undefined =>
  PackageFile.parse(JSON.parse(readFileSync(packageJson, "utf8"))).agentbase?.url;

/** The address and credential for one call. A missing address is an error, not a guessed default. */
export function settings(): { url: string; token?: string } {
  const env = Env.parse(process.env);
  const file = readConfig();
  const url = env.AGENTBASE_URL ?? file.url ?? packagedUrl();
  if (!url) throw new CliError("no API address: set AGENTBASE_URL, or run login");
  return { url, token: env.AGENTBASE_API_KEY ?? file.token };
}
