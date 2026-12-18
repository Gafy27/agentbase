<div align="center">
  <img src="docs/images/icon.png" alt="agentbase icon" width="96">

  <a href="docs/images/logo.svg"><img src="docs/images/logo.svg" alt="agentbase" width="560"></a>

  <p><strong>Run coding agents in cloud sandboxes, from your terminal, your editor or a menu-bar app.</strong></p>

  <p>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-4b4ee9?style=flat-square&labelColor=000000" alt="License: Apache 2.0"></a>
    <img src="https://img.shields.io/badge/node-%E2%89%A5%2022.18-4b4ee9?style=flat-square&labelColor=000000" alt="Node.js 22.18 or newer">
    <img src="https://img.shields.io/badge/status-pre--1.0-4b4ee9?style=flat-square&labelColor=000000" alt="Status: pre-1.0">
  </p>
</div>

<p align="center">
  <img src="docs/images/hero.png" alt="The agentbase desktop app: the machines list, one machine's page with its ADEs, and the tools tab" width="100%">
</p>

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
- **Desktop app** (Tauri) for machines, agent logins, repositories and provider keys, with T3 Code and Orca pairing.

## Desktop app

The desktop app is a menu-bar window, 380 pixels wide, with five sections: **Machines** (the sandboxes, their ADEs,
pause, resume and delete), **Agents** (sign in to Claude Code, Codex and Grok), **Repos** (GitHub, GitLab and Bitbucket),
**Providers** (sandbox provider keys) and **Tools** (Composio toolkits, one click to connect). It is a client of the local
API, so the same server the CLI uses also serves it. Its look is pure black, hairline grids, square corners, mono type
and one purple accent.

<p align="center">
  <img src="docs/images/agents.png" alt="Agents tab: Claude Code signed in, Codex and Grok to sign in" width="200">
  <img src="docs/images/providers.png" alt="Providers tab: sandbox providers, some signed in and some to connect" width="200">
  <img src="docs/images/new-machine.png" alt="New machine dialog: a name, a provider, and the vCPU and memory the provider allows" width="200">
</p>

How to use each section, with the first run, is in the [desktop guide](apps/desktop/README.md).

## Quickstart

You need Node.js 22.18 or newer, git, and an account with one sandbox provider.

```bash
git clone https://github.com/Gafy27/agentbase.git
cd agentbase
npm ci
npm run build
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

GitHub can also be connected with no token at all: the desktop app's **Repos** tab signs in through a GitHub App you own
(GitHub's device flow). Sessions then get a user token that lasts eight hours and that the server renews, and it reaches
only the repositories the App is installed on. Setting up the App takes five steps:
[docs/connectors.md](docs/connectors.md#sign-in-with-a-github-app).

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
  ades/         ADEs: paired apps installed in a sandbox (T3 Code, Orca) and terminal apps (Herdr, Amp), one registry
  storage/      SQLite schema and store
  config.ts     the config schema: every setting and its default
apps/
  desktop/      Tauri menu-bar app
  ade/          opens a terminal ADE (Herdr, Amp) on an existing machine
docs/           documentation, and docs/images (logo, screenshots)
image/          the base image recipe every sandbox is built from
packaging/      Linux, Debian and Windows package files
scripts/        builds the npm package and the Linux, Debian and Windows packages
```

## Status

agentbase is pre-1.0 and single-user: one API token, one local database. There are no accounts or teams, and
the HTTP API is not versioned yet. Known limits:

- Headless (ACP) turns run Claude Code only; Codex and Grok are interactive.
- Freestyle, Agent37 and Vercel have no interactive terminal yet; use them through ACP.
- Device machines can be registered and run the daemon, but sessions do not run on them yet.

## Contributing

Issues and pull requests are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) first, and report security problems
privately as described in [SECURITY.md](SECURITY.md). This project follows the
[Contributor Covenant](CODE_OF_CONDUCT.md).

## License

[Apache License 2.0](LICENSE). See [NOTICE](NOTICE) for attributions.
