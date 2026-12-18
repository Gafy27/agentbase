# Getting started

This guide takes you from a fresh checkout to an agent running in a cloud sandbox. It takes about ten minutes,
most of it waiting for the first sandbox image to build.

## 1. Requirements

- **Node.js 22.18 or newer** and npm. agentbase uses `node:sqlite` and runs TypeScript with Node's built-in type
  stripping.
- **git**.
- **An account with a sandbox provider**: E2B, Daytona, InstaBox, Freestyle, Agent37, boxd, Boat or Vercel
  Sandbox. You bring your own API key; agentbase creates sandboxes in your account.
- **An agent login** on this computer: Claude Code (`claude`, signed in), Codex (`codex`, signed in, or an
  OpenAI API key), or Grok (`grok login`).

## 2. Install

agentbase is installed from source.

```bash
git clone https://github.com/Gafy27/agentbase.git
cd agentbase
npm ci
npm run build
npm link
agentbase --version
```

`npm link` puts the `agentbase` command on your PATH, pointing at this checkout. Without it, run every command
below as `npm run cli -- <command>` from the checkout.

## 3. Initialize and start the server

```bash
agentbase init
agentbase serve
```

`init` creates the data directory (`~/.agentbase`, or `$AGENTBASE_HOME` when set) with:

- `config.json`, mode 0600: a random API token and a random sealing key. The CLI and the desktop app read the
  token from here; the server refuses a config file anyone else can read.
- `agentbase.db`: the SQLite database.

`init` runs once and refuses to overwrite an existing config. `serve` starts the API on `127.0.0.1:3000`.
Keep it running (see [deployment.md](deployment.md) to run it as a
service). Use a second terminal for the rest.

## 4. Add a sandbox provider key

```bash
agentbase provider add e2b
```

The key is typed hidden, checked with one read-only call to the provider, sealed and stored. Vercel asks for three
fields (team id, project id, token). You can keep several keys for one provider under different names:
`agentbase provider add e2b work`, then `--connection work` when you create a machine.

`agentbase provider list` shows what is stored (names only, never values).

## 5. Store your agent login

```bash
agentbase login claude          # or: login codex, login grok
agentbase login codex --api-key # Codex only: an OpenAI API key instead of a sign-in
```

This reads the login the agent keeps on this computer (Claude Code: the macOS Keychain or `~/.claude/.credentials.json`;
Codex: `~/.codex/auth.json`; Grok: `~/.grok`), and sends it to the server, which seals it. Each session gets a
copy in its own config directory in the sandbox, and agentbase keeps the stored login in step when the agent
refreshes it there.

## 6. Create a machine

```bash
agentbase machines create dev --provider e2b
agentbase machines list
```

A machine is a named sandbox record: a provider, a size, an idle timeout and the key it uses. The optional flags
are `--cpu`, `--memory-gib`, `--timeout-minutes` (idle time before the sandbox pauses), `--image` and
`--connection`; the sizes each provider allows are in [sandbox-providers.md](sandbox-providers.md). The sandbox
itself is created when the first session needs it. The first sandbox on a provider account builds the base image from `image/Dockerfile`, which takes a
few minutes once.

## 7. Run an agent

```bash
agentbase claude dev
```

You get Claude Code's own terminal UI, running in the sandbox. An interactive terminal needs a provider with a terminal
path: E2B, Daytona and boxd (a relayed pty) or InstaBox and Boat (ssh). On Freestyle, Agent37 and Vercel, agents run
headless through [ACP](acp.md). Exit it as usual. `agentbase codex dev` and
`agentbase grok dev` work the same way. Several sessions can share one machine.

- `--repo <url>` clones a repository (https, ssh or git@ URL) and gives the session its own git worktree. `--pick` chooses the repo from your connected GitHub account instead.
- `agentbase sessions dev` lists sessions; `--resume <id>` picks one up again.

When no session runs, the machine's sandbox pauses after its idle timeout and resumes on the next session.

## 8. Connect a git forge

```bash
agentbase connect github
agentbase connect gitlab
agentbase connect list
```

See [connectors.md](connectors.md) for the token each forge needs.

## 9. Use it from an editor

```bash
agentbase acp --check --machine dev
```

Then add `agentbase acp --machine dev` as a custom agent in your editor. [acp.md](acp.md) has the Zed and T3 Code
configuration.

## 10. Or use the desktop app

Steps 4 to 8 can also be done from the menu-bar app, in the same data folder and against the same server (step 3).
Providers holds the sandbox keys, Agents signs in the agents, Repos connects the forges, Machines creates machines
and pairs ADEs, and Tools connects Composio toolkits. Build and run it with `npm run tauri dev` in
[apps/desktop](../apps/desktop), and see [apps/desktop/README.md](../apps/desktop/README.md) for each section.

## Troubleshooting

| Message | What to do |
|---|---|
| `no config at ...: run agentbase init` | Run `agentbase init`, or set `AGENTBASE_HOME` to the directory you initialized. |
| `not authorized: the server holds a different token than this config.json` | The CLI and the server read different data directories. Use the same `AGENTBASE_HOME` for both and restart `agentbase serve`. |
| `... has mode 644; it must be 0600 or stricter` | `chmod 600 ~/.agentbase/config.json` |
| `no claude-code login: connect your anthropic login first` | Run `agentbase login claude`. |
| `cannot reach the agentbase server at http://127.0.0.1:3000` | `agentbase serve` is not running, or listens on another `host`/`port`. |
