// Where an agent's files live in a sandbox, as the shell sees them ($HOME is expanded there). Every path follows from an agent's directory
// name (AgentProvider.dir) and a session's id, so no other code writes one.

/** An agent's own home in the sandbox, where its login is placed for a turn or a launch that is not per session. */
export const nativeDir = (dir: string) => `"$HOME/.agentbase/native/${dir}"`;
/** The folder of one session on a shared machine: its config dirs, its HOME and its env file. */
/** The config directory of a session's launch, as a shell word once the shell has exported AGENT_CONFIG_DIR to it (src/session/interactive.ts). */
export const CONFIG_DIR_WORD = '"$AGENT_CONFIG_DIR"';

export const sessionRoot = (id: string) => `"$HOME/.agentbase/sessions/${id}"`;
/** The config directory of one interactive session on a shared machine: its own login and its own conversation files. `id` is a UUID the server made. */
export const sessionDir = (dir: string, id: string) => `"$HOME/${sessionDirPath(dir, id)}"`;
/** The same directory as sessionDir, relative to HOME, for a place that writes a file through the provider's API (src/agents/login.ts placeLoginFile). */
export const sessionDirPath = (dir: string, id: string) => `.agentbase/sessions/${id}/${dir}`;
/** The OS-level home of one session: git config, gh and caches. It is set as HOME in the session's terminal, and the work dir is under it. */
export const sessionHome = (id: string) => `"$HOME/.agentbase/sessions/${id}/home"`;
/** The working directory of one session: its own git worktree, or an empty directory when no repo is named (src/session/workspace.ts). */
export const sessionWorkdir = (id: string) => `"$HOME/.agentbase/sessions/${id}/home/work"`;
