// The launch of an interactive agent session in the sandbox, as the Worker writes it. The local server builds the same launch in
// src/session/interactive.ts and src/agents/claude-code/index.ts. Those files read the disk, so the Worker builds the command here, with the
// same flags for the same inputs, and test/launch.test.ts holds the command to the local one's text.
//
// Every builder is a pure string function. The shell helpers, the paths, the seed and the workspace are the local server's own modules, which
// import nothing a Worker lacks.

import { quote } from "../../src/sandbox/shell.ts";
import { placeFile, readBackFile } from "../../src/agents/files.ts";
import { CONFIG_DIR_WORD, sessionDir, sessionWorkdir } from "../../src/agents/paths.ts";
import { seedCommandOf, type SeedFile } from "../../src/agents/seed-files.ts";
import { DEFAULT_PERMISSIONS } from "../../src/session/defaults.ts";
import { workspaceCommand } from "../../src/session/workspace.ts";
import settingsTemplate from "../../src/agents/claude-code/templates/settings.json";

/** The file Claude Code reads its login from, in its config dir (src/agents/claude-code/login-file.ts CREDENTIALS_FILE). */
export const CLAUDE_LOGIN_FILE = ".credentials.json";

/** The agent's folder in a session's config dir. Claude Code's is `claude` (src/agents/claude-code/index.ts `dir`). */
const CLAUDE_DIR = "claude";

/** Claude Code's permission mode for an interactive launch: edits are allowed, and anything else would prompt the person at the terminal. */
const INTERACTIVE_MODE = "acceptEdits";

/** Claude Code's name for a spec tool: capitalised (`bash` is `Bash`). The same rule as the local server's `toolName`. */
const toolName = (tool: string) => tool[0]!.toUpperCase() + tool.slice(1);

/** The tools that may read or write the login file. They are denied in every launch, whatever the session allows. */
const LOGIN_DENY = ["Read", "Edit", "Write"].map((tool) => `${tool}(**/${CLAUDE_LOGIN_FILE})`);

/** The seed for a new config dir: the template files of Claude Code (src/agents/claude-code/templates). Only the files it names are seeded. */
export const CLAUDE_SEED: SeedFile[] = [{ name: "settings.json", content: new TextEncoder().encode(`${JSON.stringify(settingsTemplate)}\n`) }];

/** The directory a session's Claude Code config lives in, as a shell word. */
export const claudeConfigDir = (session: string): string => sessionDir(CLAUDE_DIR, session);

/**
 * The command that runs Claude Code interactively in a session: its config dir from the shell's AGENT_CONFIG_DIR, its model, its conversation
 * (a new id, or resumed), and the settings that allow the spec's tools and deny the login. It is the local server's command with no MCP servers
 * and no approval hook, since a cloud terminal session has neither.
 */
export function claudeLaunch(input: { model: string; session: string; resume: boolean }): string {
  const settings = {
    permissions: { allow: DEFAULT_PERMISSIONS.allow.map((rule) => toolName(rule.tool)), deny: [...LOGIN_DENY] },
  };
  const flags = [
    `--model ${quote(input.model)} --permission-mode ${INTERACTIVE_MODE}`,
    `--append-system-prompt ${quote("")}`,
    `--settings ${quote(JSON.stringify(settings))}`,
  ];
  const conversation = input.resume ? `--resume ${quote(input.session)}` : `--session-id ${quote(input.session)}`;
  return [`CLAUDE_CONFIG_DIR=${CONFIG_DIR_WORD} claude`, ...flags, conversation].join(" ");
}

/**
 * The script the tmux session runs: the config dir, the working directory, then Claude Code. The shell exports AGENT_CONFIG_DIR, which the
 * launch reads (CONFIG_DIR_WORD), as the local server's does.
 */
export function sessionInner(input: { model: string; session: string; resume: boolean }): string {
  return `export AGENT_CONFIG_DIR=${claudeConfigDir(input.session)} && cd ${sessionWorkdir(input.session)} && ${claudeLaunch(input)}`;
}

/**
 * The command that starts the session's tmux session in the background, once. A session whose tmux session is already running is left as it
 * is, so a start after a dropped terminal does not run the agent twice. The terminal then attaches to it (`tmux attach -t`, terminal.ts).
 */
export function tmuxStartCommand(session: string, inner: string): string {
  return `tmux has-session -t ${session} 2>/dev/null || tmux new-session -d -s ${session} ${quote(inner)}`;
}

/**
 * The command the local server returns for a session: `tmux new-session -A`, which attaches to a running session and starts one otherwise.
 * The Worker returns it so the response has the same shape, though a pty attach runs its own command.
 */
export function tmuxAttachCommand(session: string, inner: string): string {
  return `tmux new-session -A -s ${session} ${quote(inner)}; exit`;
}

/** The command that writes the agent's login into the session's config dir, owner-only. The login is in the command as base64, never a path. */
export function loginPlacement(session: string, login: string): string {
  return placeFile(claudeConfigDir(session), CLAUDE_LOGIN_FILE, login);
}

/** The command that reads the login back after a session, when the agent may have refreshed it. Empty output when the file is not there. */
export function loginReadBack(session: string): string {
  return readBackFile(claudeConfigDir(session), CLAUDE_LOGIN_FILE);
}

/**
 * The setup a session runs before its agent starts, in one command: the working directory (a worktree of the repo, or an empty directory), the
 * seed of the config dir (only the files it lacks), and the login. Run after the git setup (git.ts gitScript).
 */
export function sessionPlacement(input: { session: string; repo: string | null; login: string }): string {
  return [
    workspaceCommand(input.session, input.repo),
    seedCommandOf(CLAUDE_SEED, claudeConfigDir(input.session)),
    loginPlacement(input.session, input.login),
  ]
    .filter((part) => part !== "")
    .join(" && ");
}
