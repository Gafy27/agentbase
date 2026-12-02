# agentbase

**Status: DRAFT, design only.** No code exists. Every spec is an unreviewed architecture pass 1. Nothing is BINDING.

agentbase is a managed agents platform built from scratch. You describe an agent in a YAML file and apply it. Then you chat with it from a terminal. Each chat runs a coding harness (Claude Code or Codex) inside a cloud sandbox owned by a sandbox provider (E2B, Daytona or InstaBox). The control plane runs outside the sandbox. It stores agents, sessions, messages and events in Postgres, starts and stops sandboxes, and streams what the agent does back to you.

The shape follows Brainbase's Universal Managed Agents ([post](https://brainbaselabs.com/blog/universal-managed-agents)): a control plane outside the sandbox, an agent spec, sessions with statuses, and harness and sandbox adapters. The research behind each choice is in each phase's `indexing/` folder.

## v1 in one paragraph

An operator creates an organization and an API key. A developer signs in once to Claude or ChatGPT through `login` (or registers API keys instead), writes an agent spec, runs `agent apply`, and gets a versioned agent. The spec picks the harness, the sandbox provider, a size and an optional image. `agent list` shows the org's agents. `chat` opens a session with one agent: the service starts a sandbox from the prebuilt base image, binds the current credential through a model proxy (the sandbox sees only a placeholder), runs the harness for each message, and streams its events to the terminal. `stop` ends the session and destroys the sandbox. A crashed worker never loses events and never leaves a sandbox running.

## Design

The phase plan is [`phases/README.md`](phases/README.md).

| Phase | What it delivers |
|-------|------------------|
| [1 — Agents and sessions API](phases/phase-1/README.md) | Agent spec, storage, API keys, the session API and its event stream |
| [2 — Worker and crash recovery](phases/phase-2/README.md) | Turns run by stateless workers; a crash loses nothing and orphans nothing |
| [3 — Sandbox, harness and credentials](phases/phase-3/README.md) | Base image and E2B, Daytona and InstaBox adapters, Claude Code and Codex adapters, API keys and subscription logins bound at start through a model proxy |
| [4 — CLI](phases/phase-4/README.md) | `login`, `agent apply`, `agent list`, `chat`, `stop` |

## Not in v1

Cut to keep v1 minimal (owner, t477u, t480u, t482u, t483u, t485u). None of these appears in a spec.

- Modal and self-hosted sandbox providers. Harnesses other than Claude Code and Codex.
- Files API, `files push` and `files pull`, mounted folders shared across sessions.
- A shell into the machine, a machines API, port previews.
- Extra CLI commands (`attach`, `logs`, `send`, `show`) and output formats for scripts.
- Web, Slack, MCP-server and webhook surfaces.
- Skills, commands, subagents and hooks in the agent spec.
- Setup commands and disk size in the spec. Nothing installs at session start; a custom image must be built ahead of time on top of the base image.
- Subscription logins for anyone but the user who owns them. A login serves only its own user's sessions (see P3.3 and its terms blockers).
- An egress proxy or network allowlist.
- An API for setting secret values. Operators write them into the secret manager.
- Human approvals mid-turn and the `need_more_info` status.
- Org signup, SSO, roles, audit log and tracing.
- An LLM gateway with bring-your-own-key routing and spend tracking.
- Install into a customer's own cloud.
- A durable workflow runtime such as DBOS.

## Roadmap after v1 (not designed)

1. Files API and the CLI commands that use it.
2. Egress allowlist and provider-side secret injection.
3. More surfaces: web, Slack, MCP server, webhooks.
4. Enterprise: SSO, roles, audit and tracing, LLM gateway, in-customer-cloud install, self-hosted sandboxes.
5. Multi-step orchestration, where a durable runtime may pay off.
