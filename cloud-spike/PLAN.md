# agentbase cloud: plan

Decided with the owner:

- **Sign-in:** GitHub. Per-user accounts. The CLI and desktop open a browser sign-in once and keep a token.
- **First deployment:** core only. Machines, provider keys, agent logins, git connections, interactive and headless sessions on E2B.
  Later: the other sandbox providers, Composio tools, T3/Orca pairing, the device daemon.
- **Local mode:** kept. The CLI and desktop choose a server (this computer or the cloud) by setting a URL and token.
- **Other agents:** an MCP server plus per-agent API tokens, so MCP clients can start machines and sessions.

## Milestones

1. **Accounts and tokens.** GitHub OAuth sign-in on the Worker. A user row per GitHub account. API tokens (hashed, scoped,
   revocable). Replaces the single bearer token in `cloud-spike`. *Needs input: a GitHub OAuth app (client id and secret).*
2. **Core API on Workers.** Port the routes the CLI and desktop call (`/machines`, `/providers`, `/connections`,
   `/connectors`, `/sandbox-providers`, `/subscriptions`) on the existing `Store` Durable Object. Reuse `src/api/server.ts`
   request shapes and zod schemas.
3. **Client switch.** Add `AGENTBASE_URL` and `AGENTBASE_TOKEN` to the CLI, and a server setting in the desktop app's
   Rust shell (it hard-codes `127.0.0.1:3000` in `apps/desktop/src-tauri/src/config.rs`). Add `agentbase login`.
4. **Agent sessions.** Turns run in E2B. The log pump moves to Durable Object alarms. Events stream over SSE.
5. **Interactive terminals.** Relay the E2B pty websocket through the Worker (`WebSocketPair`, hibernation API), for
   `agentbase claude <machine>`.
6. **MCP server.** Tools: list and create machines, start a session, send a turn, read events. Each MCP client uses its own token.
7. **Hardening.** Rate limits, per-user quotas, secrets rotation, logs, and the free-plan CPU and subrequest checks
   on real load.

## Known constraints

- Workers free plan: 10 ms CPU per request, 50 subrequests per invocation. Turns and pumping need alarms and short requests.
  Expect the Workers Paid plan (about $5 a month) once milestone 4 runs.
- `nodejs_compat` is required for the E2B SDK. Tests load it lazily.
- The vault must stay byte-compatible with `src/credentials/vault.ts`, so existing sealed data can be imported.
