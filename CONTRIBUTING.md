# Contributing to agentbase

Thanks for helping. This file covers how to set up the repository, the checks a change must pass, and the
conventions the code follows.

## Set up

You need Node.js 22.18 or newer (the code runs TypeScript directly with Node's type stripping) and git.

```bash
git clone https://github.com/Gafy27/agentbase.git
cd agentbase
npm ci
npm run typecheck
npm test
```

The desktop app is a separate package with its own dependencies:

```bash
cd apps/desktop
npm ci
npm run typecheck
npm test
```

Building the desktop shell also needs Rust and the [Tauri prerequisites](https://tauri.app/start/prerequisites/).

## Before you open a pull request

- `npm run typecheck` and `npm test` pass at the root (CI runs both, and the desktop checks).
- New behavior has a test next to the code (`*.test.ts`, `node:test`). Tests never call a real provider:
  use the fakes (`src/session/fake-sandbox.ts`, `src/gateway/test-http.ts`, `src/test-db.ts`).
- User-facing changes update the docs in `docs/` and the README when a command or setting changes.
- One logical change per commit, with a message that says why.

## Conventions

- **No provider names in shared code.** Sandbox providers, agents, connectors, git forges, ACP client profiles
  and service ADEs each live in their own folder and are listed in one registry. Shared code looks them up
  there. `src/gateway/conformance.test.ts` and `src/acp/core/boundary.test.ts` enforce this for the gateway
  and the ACP core.
- **Settings live in the config schema** (`src/config.ts`) with a documented default, not as literals in code.
  Protocol constants live in `Protocol` in the same file.
- **Every input boundary is parsed with zod**: request bodies, CLI flags, files read from disk, provider replies.
- **Secrets are never logged or printed.** Keys are typed hidden in the CLI, sealed before they are stored, and
  scrubbed from provider error messages.

## Adding a provider

- Sandbox provider: docs/sandbox-providers.md, "Adding a provider".
- Git forge or connector: docs/connectors.md, "Adding a git provider" and "Adding a connector".
- Agent (harness): docs/agents.md, "Adding an agent".
- ACP client profile: docs/acp.md, "Adding a client".

## License

By contributing you agree that your contributions are licensed under the Apache License 2.0 (see LICENSE).
