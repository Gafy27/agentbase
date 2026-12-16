# Code survey: Gafy27/agentbase at main@a07fdb1

Read on 2026-12-15 after `git fetch`. `main` is three commits past the OSS merge `5b48ddc`: two desktop restyles and `a07fdb1` "Replace the tool gateway with Composio". These are facts about the code, not decisions.

## Process and storage

- One Node process runs the API for one user. Storage is one SQLite file (`src/storage/schema.sql`). Every table carries `user_id`, and there is one API token in `config.json`.
- The `machines` table holds the name, the provider, `provider_sandbox_id`, size, idle timeout, state, a claim lease (`claimed_until`), the harness session, and the Composio session columns (`composio_session_id`, `composio_mcp_url`, `composio_expires_at`, `composio_toolkits`; added in `src/storage/store.ts`).
- Machine states are creating, running, paused and destroyed (`src/storage/entities.ts` `MachineState`).
- `events` belong to an agent session and a turn, not to a machine.

## Provider adapter

- One interface, `SandboxProvider`, in `src/sandbox/sandbox.ts`. It holds sizes, limits, a supervisor kind, a driver and a key check. A driver supplies create, suspend, resume, destroy and exec (`src/sandbox/adapter.ts`).
- The registered providers are e2b, daytona, instabox, freestyle, agent37, boxd, boat and vercel, plus device machines (`src/sandbox/index.ts`). **There is no modal adapter and no lizard adapter.**
- Provider keys are sealed per user in `sandbox_connections`.

## Model credential

- `agentbase login <agent>` reads the agent's login on the computer and sends it to the API. The API stores it sealed in the `subscriptions` table and places it in the machine at launch (`src/agents/login.ts`).
- The desktop Agents tab runs that command in a local terminal (`apps/desktop/src/views/Agents.tsx`).

## Git

- The forges are GitHub, GitLab and Bitbucket, behind a git provider registry (`src/connectors/git/registry.ts`).
- Each forge connection is a personal or access token, sealed in `connections`.
- The machine gets one credential helper and per-forge cache files under `/tmp/agentbase/cache/git` (`src/connectors/git/sandbox.ts`). It gets no `GIT_TOKEN` environment variable. The token never reaches `.git/config`.
- A GitHub App module mints installation tokens (`src/connectors/github/app.ts`), but no launch uses it yet. There are no GitLab or Bitbucket OAuth apps.

## Tools

- The tool gateway, its placeholder substitution, MCP proxy and SSRF guard were deleted in `a07fdb1`.
- Tools come from Composio, with one session per machine (`src/composio/box.ts`, `src/composio/sdk.ts`):
  - sessions are created with `mcp: true` and `sandbox.enable: false`;
  - empty headers fail the launch with an error naming both origins;
  - the session is resumed until a renewal margin and then replaced.
- Identities live in `composio_identities` (the id is opaque, never a foreign key) and grants in `enabled_tools`.
- Tool ids map to toolkit slugs in config `composio.tools`, and the defaults are in `composio.defaultTools`.
- `docs/composio.md` lists the session lifetime as an unverified estimate.

## Desktop app

- Tauri 2 with a React webview. The Rust shell is the only path to the API: it reads the token from `config.json` and adds it to each request, so the webview never sees it (`apps/desktop/src-tauri/src/api.rs`, `config.rs`).
- It opens local PTYs for CLI commands (`src-tauri/src/pty.rs`).
- The tabs are Machines, Agents, Repos and Providers (`apps/desktop/src/App.tsx`).
- **There is no sign-in, no cloud mode, no keychain use and no upgrade screen today.**

## Interactive terminals

- The server relays a PTY over a websocket, or gives short-lived SSH credentials (`src/sandbox/pty.ts`, `src/sandbox/attach.ts`).
