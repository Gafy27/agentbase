// Claude Code's login (P3.3, P19.4): the shape of its credentials file, and the login on a laptop as Claude Code keeps it. The file holds the
// refresh token too, which is what lets a sandbox keep the login current.

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

/** The name of the credentials file in Claude Code's config dir. */
export const CREDENTIALS_FILE = ".credentials.json";

/** The shape of Claude Code's own credentials file. The refresh token is what lets the sandbox refresh the login itself. */
export const CredentialsFile = z.object({
  claudeAiOauth: z.object({
    accessToken: z.string().min(1),
    refreshToken: z.string().min(1),
    expiresAt: z.number().int().positive(),
  }).passthrough(),
}).passthrough();
export type CredentialsFile = z.infer<typeof CredentialsFile>;

/** Parses a Claude Code credentials file, as the laptop has it or as the sandbox wrote it back. */
export const parseCredentials = (text: string): CredentialsFile => CredentialsFile.parse(JSON.parse(text));

/** The prefix of a Claude Code subscription token (`claude setup-token`). Any other `sk-ant-` token is an API key. */
const SUBSCRIPTION_PREFIX = "sk-ant-oat";
const API_KEY_PREFIX = "sk-ant-";

/** The kind of a pasted Claude secret, or null when it is not one. */
export const kindOf = (secret: string) => (secret.startsWith(SUBSCRIPTION_PREFIX) ? "subscription" : secret.startsWith(API_KEY_PREFIX) ? "api-key" : null);

/**
 * The login on this computer, as Claude Code keeps it: the macOS Keychain item, else its credentials file. Throws, with the message the
 * person sees, when there is none.
 */
export function localLogin(): string {
  if (process.platform === "darwin") {
    const found = spawnSync("security", ["find-generic-password", "-s", "Claude Code-credentials", "-w"], { encoding: "utf8" });
    if (found.status === 0 && found.stdout.trim()) return found.stdout.trim();
  }
  const file = join(homedir(), ".claude", CREDENTIALS_FILE);
  if (existsSync(file)) return readFileSync(file, "utf8");
  throw new Error("no Claude Code login on this computer: run claude and sign in, then run login claude-code again");
}
