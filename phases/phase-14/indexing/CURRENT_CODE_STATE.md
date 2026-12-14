# Current code state: what a session reads from its agent, and what automatic connections would replace

**Kind:** module
**Source:** `agentbase` working tree on `main` (HEAD 62848fd plus 54 uncommitted changes, read 2026-12-02), read-only: `src/storage/{schema.sql,store.ts,entities.ts}`, `src/worker/{queue,turn,gateway,connections}.ts`, `src/agent-spec/{schema,canonical,apply}.ts`, `src/harness/{spec,claude-code,codex}.ts`, `src/proxy/{proxy,gateway}.ts`, `src/api/server.ts`, `src/cli/{main,chat,sessions,screen}.ts`. `npm test` was run locally: 243 pass, 130 s, against PGlite. No remote database or deployed environment was touched.
**Concerns:** Phase 14 and Phase 15.
**Verdict axis:** live
**Status:** draft

**Question:** Where does a session depend on a stored agent version today, and what do the connection, gateway and harness code do with it?

## Answer in plain language

The stored agent version is the only source of a turn's runtime configuration. Removing `agent_version_id` is not a column change: five things must move off the spec. A session cannot start without an agent, a person cannot choose a sandbox type per session, and tool connections are used only when the agent file lists them. Spec `${NAME}` secrets are never resolved anywhere. [S]

## Key findings and evidence

| # | Claim | Source |
|---|-------|--------|
| 1 | `claimTurn` inner-joins `agent_versions`; a session with no version is never claimed. The spec is `v.canonical AS spec`. | `queue.ts:65-69` |
| 2 | The sandbox (provider, size, connection, named id) is read from `turn.spec.sandbox` when the machine row is made. | `turn.ts:54` |
| 3 | Harness and model come from `turn.spec.run`; the harness command receives the whole spec. | `turn.ts:106,157` |
| 4 | Tool connections are planned from `spec.connectors`; absent means none, and a listed connector with no usable connection throws `ToolRefusedError` (the turn fails). | `worker/gateway.ts:29-66` |
| 5 | "Shared sandbox uses org connections only" is derived from `spec.sandbox.id !== null`. | `worker/gateway.ts:33` |
| 6 | A turn uses one GitHub installation, the first connection that covers the repositories. | `worker/gateway.ts:26,51-60` |
| 7 | `createSession` selects the version by agent name or version id; no match raises "agent not found". | `store.ts:637-657` |
| 8 | `listSessions` inner-joins versions and agents to name the session's agent. | `store.ts:609` |
| 9 | `sessions.agent_version_id` is `NOT NULL`. | `schema.sql:39` |
| 10 | `connections` (tool connections: GitHub, Firecrawl) has `user_id` null for org scope. `sandbox_connections` (provider keys) is org-only, keyed by org, provider and name, with no user column. | `schema.sql:260`, `sandbox_connections` |
| 11 | `resolveConnection`: a named connection is used; otherwise the provider's only connection; several is an error. | `worker/connections.ts:17-25` |
| 12 | The provider list is `PROVIDERS`; sizes and the default timeout are constants in the hand-written parser, which is not zod (only `Connectors` and the queue's `Spec` are). | `agent-spec/schema.ts:17,111-147,76` |
| 13 | The GitHub access default `read` is in the agent file's `Connectors` schema. | `agent-spec/schema.ts:79` |
| 14 | Nothing in `worker/` reads `spec.secrets`; the Claude adapter passes MCP headers verbatim, so `${NAME}` is never resolved. The Codex adapter expects the shell to fill them from an environment that never holds them. | `claude-code.ts:68`, `codex.ts:72-77`, `turn.ts:147-150` |
| 15 | Codex turns fail before a sandbox exists: `PROXIED["codex"]` is null. Codex runs with `--dangerously-bypass-approvals-and-sandbox`. | `turn.ts:37,129`, `codex.ts:83` |
| 16 | Turns run headless (`claude -p`, `--permission-mode acceptEdits`); the source comment says anything else that would prompt is denied. The system prompt flag is always passed. | `claude-code.ts:10-11,72-73` |
| 17 | Session status is running, idle, stopped or failed; there is no waiting-for-approval state. Denied calls reach the CLI as `denied:` lines. | `entities.ts:37`, `cli/render.ts:101` |
| 18 | The gateway picks the connector by request host only; a placeholder is bound to one connector and, for tools, one connection. | `proxy.ts:148`, `store.ts:150-185` |
| 19 | `placeholderCaller` re-checks that a personal connection's owner is an active member, but not that the owner is the turn's user. | `store.ts:178-179` |
| 20 | `migrate()` re-runs all of `schema.sql` on every start, split on `";\n"`. A `RENAME TABLE` or a `DO $$` block would break it. | `store.ts:42-45` |
| 21 | `POST /agents` has no role check: any member (or key) may apply an agent, and so may pick any org provider connection. | `server.ts:156-159` |
| 22 | The CLI's `/new` asks for an agent (one, or a picker) and fails with "no agents yet" when there are none. | `cli/chat.ts:208-215` |

## Assumptions not checked

- Headless Claude Code denies MCP tools that are not in `permissions.allow`. Only the source comment says so.
- `--permission-prompt-tool` exists and works with `-p` in the installed Claude Code version.
- MCP `readOnlyHint` annotations are common enough to make a read-only default usable.
