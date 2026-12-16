# Composio sessions, MCP and credentials

Read on 2026-12-15 from docs.composio.dev. The repository pins `@composio/core` 0.32.0 (`docs/composio.md`).

| Fact | Quote or summary | Source |
|------|------------------|--------|
| MCP is opt-in | "Opt into MCP by passing `mcp: true` when you create the session." Read `session.mcp.url` and `session.mcp.headers`. Resuming uses the same flag. | [Using sessions via MCP](https://docs.composio.dev/docs/sessions-via-mcp) |
| Origin rule | Headers are attached only when the MCP URL has the API base URL's origin. With `mcp: true` a mismatch throws `ComposioMCPDestinationError` naming both origins. Without it, headers come back empty and a warning names both origins. | [TS SDK: Sessions](https://docs.composio.dev/reference/sdk-reference/typescript/sessions) |
| **What the headers carry** | "`session.mcp.headers` holds the credential the SDK used to create or load the session, and nothing else." A project API key is exported as `x-api-key`, reaching "that one project". A user API key is exported as `x-user-api-key`, reaching "every project the user can reach". "Treat the exported config as a secret." | [Using sessions via MCP](https://docs.composio.dev/docs/sessions-via-mcp) |
| Scoped keys exist | A scoped project API key reaches "a chosen subset of a single project's resources", for example tool execution without connected-account management. Session management and session tool execution are separate permissions. | [Authenticating to Composio](https://docs.composio.dev/reference/authenticating-to-composio), [Create and reuse](https://docs.composio.dev/docs/sessions/create-and-reuse) |
| **Sessions do not expire** | "Sessions persist on the server and don't expire." Every create returns a new session id. | [Create and reuse](https://docs.composio.dev/docs/sessions/create-and-reuse) |
| Sandbox toggle | `sandbox: { enable: false }` removes `COMPOSIO_REMOTE_WORKBENCH` and `COMPOSIO_REMOTE_BASH_TOOL` and rejects direct sandbox calls. | [Set sandbox options](https://docs.composio.dev/docs/sessions/sandbox-settings) |
| Keys stay server-side | "Keep every project API key on the server … never expose them to browser or mobile clients." | [Production readiness](https://docs.composio.dev/docs/production-readiness) |

Consequences (P1.5, blocker B-1):

- Writing `session.mcp.headers` into a machine puts a Composio project-scoped credential on a machine whose agent can read it. With a default project key, that credential reaches every user's connections in the project.
- `mcp_expires_at` cannot mirror a Composio expiry, because there is none. It is our own rotation horizon, from config.
