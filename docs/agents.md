# Agents

agentbase runs the agents' own CLIs in your sandboxes, signed in with your own login.

| Agent | CLI command | `login` | Login read from (on this computer) | API key | Interactive | Headless (ACP) |
|---|---|---|---|---|---|---|
| Claude Code (`claude-code`) | `agentbase claude` | `agentbase login claude` | macOS Keychain, else `~/.claude/.credentials.json` | no | yes | yes |
| Codex (`codex`) | `agentbase codex` | `agentbase login codex` | `~/.codex/auth.json` | `--api-key` | yes | not yet |
| Grok (`grok`) | `agentbase grok` | `agentbase login grok` | `~/.grok/auth.json` | no | yes | not yet |

The agent CLI versions are pinned in [`image/Dockerfile`](../image/Dockerfile) (headless flags change between releases).
The models each agent offers are listed by `GET /agents`; the first is the default. `agents.<name>.models` in config.json replaces them, and `image.args` overrides a pinned CLI version. `defaultAgent` in
[configuration](configuration.md) picks the agent for a session that names none.

## How a login is used

1. `agentbase login <agent>` reads the login file the agent keeps on this computer and sends it to the server, which
   seals and stores it. You need to be signed in to the agent locally first.
2. Before a run, the server refreshes a Codex sign-in whose access token runs out within `limits.loginRefreshHours`
   (48 by default), and stores the new tokens. OpenAI rotates the refresh token on each refresh, so the copies in
   sandboxes are replaced on the next sync rather than refreshed there.
3. Each session gets a copy in its own config directory in the sandbox (`$HOME/.agentbase/sessions/<id>/...`), so
   sessions on one machine do not share state. Where the provider has a file API (E2B, Vercel Sandbox) the login is
   written through it, so it never appears in a command line; other providers place it by a command.
4. The agent refreshes its token in the sandbox as it normally would. When the session ends, the server reads the file
   back and stores the refreshed login, so the next session starts current.

Run `agentbase login <agent>` again whenever you sign in again locally.

## Sessions

```bash
agentbase claude dev --repo https://github.com/you/project
agentbase sessions dev
agentbase claude dev --resume <session-id>
```

- Each session runs in a named `tmux` session in the sandbox, so a dropped connection reattaches.
- With `--repo`, the sandbox keeps one clone and each session gets its own git worktree on its own branch. `--pick` chooses the repo from your GitHub connection's list instead of typing its URL.
- `--verbose` prints the setup steps.

## Adding an agent

An agent is one folder under `src/agents/<name>/` and one line in `AGENT_LIST`
([`src/agents/registry.ts`](../src/agents/registry.ts)).

1. **Add the CLI to the image**: install a pinned version in [`image/Dockerfile`](../image/Dockerfile). Changing the RUN
   steps makes a new image name, so every provider account rebuilds it once.
2. **Write the login**, `src/agents/<name>/login.ts`: the login file's name and schema, `tokenOf` (the part a refresh
   keeps), `localLogin()` (where the agent keeps it on a laptop), `kindOf` for pasted secrets, and `fromApiKey` if the
   file can hold an API key. Error messages are what the person sees.
3. **Write the provider**, `src/agents/<name>/index.ts`, exporting an `AgentProvider`
   ([`src/agents/agent.ts`](../src/agents/agent.ts)): `name`, `label`, `binary`, `dir`, `home`, `models`,
   `login`, `headless` (`null` for interactive only) and `command(spec, launch)`, which returns the shell command
   that starts the agent for a launch, with its home pointed at the session's config directory.
4. **Register it** in `AGENT_LIST`. The CLI gets `agentbase <binary>` and `agentbase login <binary>`, and the API and
   desktop app list it.
5. **Headless turns** (optional): implement `HeadlessRun`, which runs one turn with its prompt in a file and turns each
   output line into events (see [`src/agents/claude-code/stream.ts`](../src/agents/claude-code/stream.ts)), plus the
   approval hook wiring.
6. **Test**: add a login test like [`src/agents/claude-code/login.test.ts`](../src/agents/claude-code/login.test.ts), and
   cover its `command` for each launch mode in [`src/agents/agents.test.ts`](../src/agents/agents.test.ts).
