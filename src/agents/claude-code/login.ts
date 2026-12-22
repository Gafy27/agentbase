// Claude Code's login: the shape of its credentials file, and the login on a laptop as Claude Code keeps it. The file holds the
// refresh token too, which is what lets a sandbox keep the login current.

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { CREDENTIALS_FILE } from "./login-file.ts";

export * from "./login-file.ts";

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
  throw new Error("no Claude Code login on this computer: run claude and sign in, then run agentbase login claude again");
}
