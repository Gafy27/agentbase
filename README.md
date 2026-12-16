# agentbase

**Run coding agents in cloud sandboxes, from your terminal, your editor or a menu-bar app.**

agentbase is a small, self-hosted control plane. You pick a sandbox provider and a coding agent, and agentbase
starts the sandbox, places your agent login and git credentials in it, and connects you to the agent: an
interactive terminal session, an ACP session in an editor such as Zed, or a desktop app. Sandboxes pause when
idle and resume on the next session, so their files survive.

It runs on your own computer or server as one Node.js process with a SQLite database. Nothing is hosted for you.

```
 agentbase CLI ─┐                       ┌──────────── agentbase serve ────────────┐
 editor (ACP) ──┼── HTTP + bearer ────► │ API ── SQLite (machines, sessions,      │
 desktop app ───┘     token             │         events, sealed secrets)         │
                                        │ tools via Composio, one MCP entry      │
                                        └───────┬───────────────────────▲─────────┘
                                                │ provider SDK / API    │ MCP, session credential
                                                ▼                       │
                          sandbox (E2B, Daytona, InstaBox, Freestyle, Agent37, boxd, Boat, Vercel)
                            └─ agent: Claude Code | Codex | Grok, with git credentials for
                               GitHub, GitLab or Bitbucket
```

## Features

- **Eight sandbox providers** behind one interface: E2B, Daytona, InstaBox, Freestyle, Agent37, boxd, Boat and
  Vercel Sandbox. Each lives in its own folder under `src/sandbox/`; adding one is a folder and a line in the registry.
- **Three agents**: Claude Code, Codex and Grok, signed in with your own login (Codex also takes an API key).
- **Interactive sessions** in your terminal (`agentbase claude dev`), several per machine, each in its own git
  worktree when you pass `--repo`, resumable with `--resume`. Available on E2B, Daytona, boxd and InstaBox.
- **Editor sessions over ACP** (Agent Client Protocol) for Zed, T3 Code or any ACP client, running Claude Code
  headless on any provider, with per-tool approvals (`ask`, `edits`, `all`). Your local uncommitted changes go
  with the session, minus secret files.
- **Git forges**: GitHub, GitLab (gitlab.com or self-managed) and Bitbucket, behind a git provider registry. One
  credential helper serves every connected forge, and `gh` works for GitHub.
- **Tools from Composio**: each sandbox gets one MCP server entry, with a session credential that expires and is renewed.
  The Composio key stays in the control plane. See [docs/composio.md](docs/composio.md).
- **Secrets sealed at rest** with AES-256-GCM. Keys are typed hidden and never printed.
- **Desktop app** (Tauri) for machines, agent logins, repositories and provider keys, with T3 Code pairing.

## Quickstart

You need Node.js 22.18 or newer, git, and an account with one sandbox provider.

```bash
git clone https://github.com/Gafy27/agentbase.git
cd agentbase
npm ci                       # installs and builds dist/ (the prepare step)
npm link                     # puts the agentbase command on your PATH

agentbase init               # creates ~/.agentbase: config.json (token, sealing key) and the database
agentbase serve              # API on 127.0.0.1:3000; leave it running
```

In a second terminal:

```bash
agentbase provider add e2b                    # paste your E2B API key (typed hidden)
agentbase login claude                        # sends your local Claude Code login, sealed
agentbase machines create dev --provider e2b
agentbase claude dev                          # Claude Code in the sandbox, in this terminal
```

To work on a repository, connect its forge and pass `--repo`:

```bash
agentbase connect github                      # paste a personal access token
agentbase claude dev --repo https://github.com/you/project.git
```

The full walkthrough, with every provider, is in [docs/getting-started.md](docs/getting-started.md).

## Desktop app

The desktop app is a menu-bar client of the server above, so it needs `agentbase init` and `agentbase serve` first.
Installers are built by the [Desktop installers](.github/workflows/desktop-installers.yml) workflow (Actions >
Desktop installers > Run workflow); each run keeps them as artifacts. They are not signed yet.

| OS | Installer | Install |
|----|-----------|---------|
| Linux (x64) | `.deb`, `.rpm`, `.AppImage` | `sudo apt install ./agentbase_<version>_amd64.deb`, `sudo dnf install ./agentbase-<version>-1.x86_64.rpm`, or `chmod +x` the AppImage and run it |
| macOS, Apple Silicon | `agentbase_<version>_aarch64.dmg` | Open the dmg and drag agentbase to Applications. Unsigned: macOS blocks the first open; right-click the app and choose Open, or run `xattr -dr com.apple.quarantine /Applications/agentbase.app` |
| macOS, Intel | `agentbase_<version>_x64.dmg` | As above |
| Windows (x64) | `.msi`, or the `-setup.exe` | Run it. Unsigned: SmartScreen says "Windows protected your PC"; choose More info, then Run anyway |

To build one yourself, see [apps/desktop/README.md](apps/desktop/README.md#installers).

## Using agentbase as a library

The package builds itself when it is installed from git or from a packed tarball (`npm pack`), so another project
can depend on a pinned commit:

```bash
npm install "github:Gafy27/agentbase#<commit>"
```

```ts
import { createServer, openStore, initStore, Config, VaultKey } from "agentbase";
```

Entry points, with type declarations: `agentbase` (the parts a host uses to build the server), `agentbase/server`,
`agentbase/serve`, `agentbase/config`, `agentbase/runtime`, `agentbase/store` and `agentbase/vault`. The list is in
[src/index.ts](src/index.ts). The server is built for one local user today: startup, authentication, sealing and the
route table are not yet replaceable from outside.

## CLI

```
agentbase init                                   create the data dir, config and database (once)
agentbase serve                                  run the API
agentbase provider add|list|remove <provider>    sandbox provider keys
agentbase machines create|list|delete            machines (a sandbox, or a device)
agentbase login claude|codex|grok                store an agent login
agentbase claude|codex|grok <machine>            an interactive agent session
agentbase sessions <machine>                     sessions on a machine, to --resume
agentbase connect <connector> | connect list     GitHub, GitLab, Bitbucket
agentbase disconnect <connector>
agentbase acp --machine <name>                   an ACP agent on stdio, for editors
agentbase daemon --token <token>                 the daemon for a device machine
```

`agentbase --help` lists every flag. See [docs/cli.md](docs/cli.md).

## Connecting GitHub and GitLab

```bash
agentbase connect github        # a classic or fine-grained personal access token
agentbase connect gitlab        # asks for a base URL (blank for gitlab.com), then a token
agentbase connect bitbucket     # a Bitbucket HTTP access token
```

Tokens are sealed in the database. When a session starts, each connected forge's token is written to an
owner-only file in the sandbox, and git's credential helper answers for that forge's host, so `git clone`,
`git push` and (for GitHub) `gh` work without the token in the environment. Use tokens scoped to the
repositories the agent should touch. Details, and how to add a forge, are in [docs/connectors.md](docs/connectors.md).

## Configuration

Settings live in `config.json` in the data directory (`~/.agentbase`, or `AGENTBASE_HOME`). `init` writes only
the token and the sealing key; every other setting has a default, listed in
[config.example.json](config.example.json). Common ones:

| Setting | Default | What it does |
|---|---|---|
| `host`, `port` | `127.0.0.1`, `3000` | where the API listens |
| `defaultAgent` | `claude-code` | the agent a session runs when it names none |
| `sandbox.sizes`, `agents.*.models`, `image.args` | providers' and agents' own | override provider sizes, agent models and pinned CLI versions |
| `connectors.*`, `composio.*` | API addresses | Bitbucket's API, and the Composio tools |
| `<provider>.*` | per provider | API endpoints, templates, regions |
| `timeouts.*`, `limits.*` | see the example | waits and retries |

Environment variables: only `AGENTBASE_HOME` and `AGENTBASE_DEVICE_TOKEN` (see [.env.example](.env.example)).
Full reference: [docs/configuration.md](docs/configuration.md).

## Documentation

- [Getting started](docs/getting-started.md)
- [Configuration](docs/configuration.md)
- [Architecture and security model](docs/architecture.md)
- [Sandbox providers](docs/sandbox-providers.md) and [agents](docs/agents.md)
- [Connectors and git providers](docs/connectors.md)
- [CLI](docs/cli.md) and [HTTP API](docs/api.md)
- [Editors over ACP](docs/acp.md)
- [Device machines](docs/devices.md) (experimental)
- [Deployment](docs/deployment.md) and [self-hosting](docs/self-hosting.md)
- [Desktop app](apps/desktop/README.md) and the [ADE tool](apps/ade/README.md)
- [Hardcoding audit](docs/HARDCODING_AUDIT.md)

## Project layout

```
src/
  api/          HTTP API (serve.ts starts it), device endpoints
  cli/          the agentbase command
  acp/          ACP adapter: core protocol, client profiles (generic, T3 Code, Zed)
  agent/        headless turns, approvals, events and failure causes
  agents/       agent registry: claude-code/, codex/, grok/
  sandbox/      sandbox provider registry and one folder per provider
  session/      interactive sessions: launch plan, workspace, terminal
  connectors/   git connector definitions (github, gitlab, bitbucket) and git/ (forge registry)
  composio/     tools: one Composio session per box, its MCP entry, connect links
  credentials/  sealing and secret scanning
  ades/         service ADEs installed in a sandbox (T3 Code)
  storage/      SQLite schema and store
  config.ts     the config schema: every setting and its default
apps/
  desktop/      Tauri menu-bar app
  ade/          opens a terminal ADE (Herdr, Amp) on an existing machine
image/          the base image recipe every sandbox is built from
docs/           documentation
```

## Status

agentbase is pre-1.0 and single-user: one API token, one local database. There are no accounts or teams, and
the HTTP API is not versioned yet. Known limits:

- Headless (ACP) turns run Claude Code only; Codex and Grok are interactive.
- Freestyle, Agent37, Boat and Vercel have no interactive terminal yet; use them through ACP.
- Device machines can be registered and run the daemon, but sessions do not run on them yet.

## Contributing

Issues and pull requests are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) first, and report security problems
privately as described in [SECURITY.md](SECURITY.md). This project follows the
[Contributor Covenant](CODE_OF_CONDUCT.md).

## License

[Apache License 2.0](LICENSE). See [NOTICE](NOTICE) for attributions.
