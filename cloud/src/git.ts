// Git credentials in the sandbox (P4.1). The helper and the cache layout are the local server's (src/connectors/git/sandbox.ts), so
// git in a cloud sandbox asks the same helper for a token. Each connection gets one owner-only cache file. The whole setup is one script
// run through the driver. A token is written as base64 inside that script, and nothing logs the script.
import { z } from "zod";
import { CACHE_DIR, GIT_HELPER, GIT_HELPER_SOURCE, HELPER_DIR } from "../../src/connectors/git/sandbox.ts";
import { quote } from "../../src/sandbox/shell.ts";
import { ForgeDetails, gitUserOf, type ForgeName } from "./connections";
import { openColumn, type Keyring } from "./vault";

/** A connection row as the User object returns it for git: its sealed token and the key id that sealed it. */
export interface GitConnectionRow {
  id: string;
  connector: ForgeName;
  details: string | null;
  sealed: Uint8Array;
  sealed_key_id: string | null;
}

/** One host's credential, opened for the write. */
export interface GitBinding {
  id: string;
  host: string;
  username: string;
  token: string;
}

/** Text as base64, so it can be written into a sandbox command without quoting. */
export const base64 = (text: string): string => Buffer.from(text, "utf8").toString("base64");

/** Opens a connection's token. Null for a connection with no git user or no host to send it to, which a turn cannot use. */
export function gitBindingOf(row: GitConnectionRow, keyring: Keyring): GitBinding | null {
  const details = ForgeDetails.safeParse(row.details ? JSON.parse(row.details) : null);
  if (!details.success) return null;
  const username = gitUserOf(row.connector, details.data);
  if (username === null) return null;
  return { id: row.id, host: new URL(details.data.base_url).host, username, token: openColumn(keyring, row.sealed, row.sealed_key_id) };
}

/** The token cache entry the helper reads: its hosts, user name and token, as the local server writes them. */
const cacheEntry = z.object({ id: z.string().min(1), hosts: z.array(z.string().min(1)), username: z.string().min(1), token: z.string().min(1) });

/**
 * The shell that installs the helper, one owner-only cache file per binding, and git's per-host config (the helper for that host).
 * Null when there are no bindings, so a sandbox with no git connection is left as it is.
 */
export function gitScript(bindings: GitBinding[]): string | null {
  if (bindings.length === 0) return null;
  const lines = [
    "set -e",
    `mkdir -p ${quote(CACHE_DIR)} ${quote(HELPER_DIR)}`,
    `printf %s ${base64(GIT_HELPER_SOURCE)} | base64 -d > ${quote(GIT_HELPER)} && chmod 755 ${quote(GIT_HELPER)}`,
  ];
  for (const binding of bindings) {
    const entry = cacheEntry.parse({ id: binding.id, hosts: [binding.host], username: binding.username, token: binding.token });
    lines.push(`(umask 077 && printf %s ${base64(JSON.stringify(entry))} | base64 -d > ${quote(`${CACHE_DIR}/${binding.id}.json`)})`);
    const key = `credential.https://${binding.host}`;
    // Replaces this host's helper, so a reconnect does not stack a second one. unset fails when there is none, which is fine.
    lines.push(`git config --global --unset-all ${quote(`${key}.helper`)} || true`);
    lines.push(`git config --global --add ${quote(`${key}.helper`)} ${quote(GIT_HELPER)}`);
    lines.push(`git config --global ${quote(`${key}.useHttpPath`)} true`);
  }
  return lines.join("\n");
}
