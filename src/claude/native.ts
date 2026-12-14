// How Claude Code gets the user's login in a sandbox (no proxy). A sandbox holds the person's own Claude Code login, copied in at the start of a run
// into an isolated config directory (~/.agentbase/native/claude), mode 0600. Claude Code refreshes the OAuth token in place, as it
// does on a laptop. After the run the refreshed file is read back and sealed again, so the control plane's copy stays current.
//
// The login is in one directory (NATIVE_DIR). An interactive session reads it there, and its end reads the refreshed file back.

import { z } from "zod";
import { quote } from "../sandbox/adapter.ts";

/** The shared config directory of a turn, as the shell sees it on the sandbox. Claude Code reads CLAUDE_CONFIG_DIR from it. */
export const NATIVE_DIR = `"$HOME/.agentbase/native/claude"`;

/** The config directory as a shell word, once the shell has set CLAUDE_CONFIG_DIR to it. Used after HOME moves to the session's home (src/session/interactive.ts). */
export const CONFIG_DIR_WORD = '"$CLAUDE_CONFIG_DIR"';
/** The config directory of one interactive session on a shared machine: its own login and its own conversation files. `id` is a UUID the server made. */
export const sessionDir = (id: string) => `"$HOME/.agentbase/sessions/${id}/claude"`;
/** The OS-level home of one session: git config, gh and caches. It is set as HOME in the session's terminal, and the work dir is under it. */
export const sessionHome = (id: string) => `"$HOME/.agentbase/sessions/${id}/home"`;
/** The working directory of one session: its own git worktree, or an empty directory when no repo is named (src/session/workspace.ts). */
export const sessionWorkdir = (id: string) => `"$HOME/.agentbase/sessions/${id}/home/work"`;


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
/** When the login expires, as Claude Code records it (milliseconds since the epoch). */
export const expiryOf = (creds: CredentialsFile): Date => new Date(creds.claudeAiOauth.expiresAt);

/** Base64 keeps any value out of the shell's quoting. The alphabet is fixed, so nothing in it can end a quote. */
const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64");

/** One shell command that writes a 0600 file in `dir`. The umask is set first, so the file is never wider. */
export const writeFile = (dir: string, name: string, text: string) =>
  `(umask 077; mkdir -p ${dir} && printf %s ${quote(b64(text))} | base64 -d > ${dir}/${name} && chmod 600 ${dir}/${name})`;

/** The login file in a config dir. Its name is what the always-on deny of a launch names (src/harness/claude-code.ts). */
export const LOGIN_FILE = ".credentials.json";

/** Copies a person's Claude Code login into `dir`. Run before each launch, so the sandbox holds the sender's login. */
export const deliverSubscription = (creds: CredentialsFile, dir: string): string => writeFile(dir, LOGIN_FILE, JSON.stringify(creds));

/** Reads the login in `dir` back after a run, when Claude Code may have refreshed it. Empty output when the sandbox has none. */
export const readBackSubscription = (dir: string): string => `cat ${dir}/${LOGIN_FILE} 2>/dev/null || true`;

