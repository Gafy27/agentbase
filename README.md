# agentbase

**Status: DRAFT, design only.** No code exists. Every spec is an unreviewed architecture draft. Nothing is BINDING.

agentbase is a managed agents platform built from scratch. You describe an agent in a YAML file and apply it. Then you chat with it from a terminal. Each chat runs a coding harness (Claude Code or Codex) inside a cloud sandbox owned by a sandbox provider (E2B, Daytona or InstaBox). The control plane runs outside the sandbox. It stores agents, sessions, messages and events in Postgres, starts and stops sandboxes, and streams what the agent does back to you.

The shape follows Brainbase's Universal Managed Agents ([post](https://brainbaselabs.com/blog/universal-managed-agents)): a control plane outside the sandbox, an agent spec, sessions with statuses, and harness and sandbox adapters. The research behind each choice is in each phase's `indexing/` folder.

## v1 in one paragraph

A developer signs up with an email and password; that creates their organization. They run `login` in the CLI (a browser handoff stores a CLI token), then optionally `login claude` or `login codex` to connect a plan, write an agent spec, run `agent apply`, and get a versioned agent. Machines use an organization API key instead of a user login. The spec picks the harness and either names a shared sandbox or picks a provider, size and optional image. `agent list` shows the org's agents. `sandbox apply` records a named sandbox; the machine starts on first use. `chat` opens a session with one agent: the service starts or reuses that sandbox from the prebuilt base image, binds the current credential through a model proxy (the sandbox sees only a placeholder), runs the harness for each message in its own folder, and streams its events to the terminal. `stop` ends the session and its process; the sandbox is destroyed only when no running or idle session remains, or when it is explicitly deleted. A crashed worker never loses events and never leaves a sandbox running.

## Design

The phase plan is [`phases/README.md`](phases/README.md).

| Phase | What it delivers |
|-------|------------------|
| [1 — Agents and sessions API](phases/phase-1/README.md) | Agent spec, storage, API keys, users and built-in login, named sandboxes, the session API and its event stream |
| [2 — Worker and crash recovery](phases/phase-2/README.md) | Turns run by stateless workers; a crash loses nothing and orphans nothing |
| [3 — Sandbox, harness and credentials](phases/phase-3/README.md) | Base image and E2B, Daytona and InstaBox adapters, Claude Code and Codex adapters, API keys and subscription logins bound at start through a model proxy |
| [4 — CLI](phases/phase-4/README.md) | `login`, `logout`, `login claude` / `login codex`, `agent apply`, `agent list`, `sandbox apply`, `sandbox list`, `sandbox delete`, `chat`, `stop` |

## Not in v1

Cut to keep v1 minimal (owner, t477u, t480u, t482u, t483u, t485u, t496u, t497u–t499u). Specs may name a cut as a non-goal; they do not design it.

- Modal and self-hosted sandbox providers. Harnesses other than Claude Code and Codex.
- Files API, `files push` and `files pull`, mounted folders shared across sessions.
- A shell into the sandbox, port previews. Stronger isolation between sessions that share a sandbox (separate filesystems or cgroups).
- Extra CLI commands (`attach`, `logs`, `send`, `show`) and output formats for scripts.
- Web, Slack, MCP-server and webhook surfaces. A minimal login and signup page is in v1, only for the CLI's browser handoff (P1.4); it is not a web product.
- Skills, commands, subagents and hooks in the agent spec.
- Setup commands and disk size in the spec. Nothing installs at session start; a custom image must be built ahead of time on top of the base image.
- Subscription logins for anyone but the user who owns them. A login serves only its own user's sessions (see P3.3 and its terms blockers).
- An egress proxy or network allowlist.
- An API for setting secret values. Operators write them into the secret manager.
- Human approvals mid-turn and the `need_more_info` status.
- Email verification and password reset (they need a mail sender; P1.4 records the cost and an operator escape hatch).
- Google sign-in, SSO, MFA and passkeys.
- Inviting a second person into an organization, and roles other than the organization's owner (P1.4 Q19).
- Audit log and tracing.
- An LLM gateway with bring-your-own-key routing and spend tracking.
- Install into a customer's own cloud.
- A durable workflow runtime such as DBOS.

## Roadmap after v1 (not designed)

1. Files API and the CLI commands that use it.
2. Egress allowlist and provider-side secret injection.
3. More surfaces: web, Slack, MCP server, webhooks.
4. Enterprise: SSO, roles, audit and tracing, LLM gateway, in-customer-cloud install, self-hosted sandboxes.
5. Multi-step orchestration, where a durable runtime may pay off.
