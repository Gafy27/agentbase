# P1.5 Tools through Composio

Status: draft
Depends on: [P1.2](PHASE1_P1.2_MACHINE_LIFECYCLE.md), [P1.3](PHASE1_P1.3_DATA_MODEL_AND_WORKER_API.md), [ADR_FIXED_DECISIONS.md](../ADR_FIXED_DECISIONS.md) F5, F8, [COMPOSIO_SESSIONS.md](indexing/COMPOSIO_SESSIONS.md)

## Design explained

Composio is the only tool layer (F5). A cloud machine's agent gets exactly one MCP server entry: the URL and headers of a Composio session created for that person, with the toolkits they enabled. agentbase runs no tool gateway, no MCP proxy and no tool OAuth (F8). The person connects toolkit accounts through Composio's own connect links.

Example: Ana enables GitHub Issues and Linear in the Tools tab.
1. The edge stores two rows in `tool_grants`.
2. When her machine is configured, the provisioner finds her Composio user id in our own mapping table (creating a random one the first time) and maps the two grants to Composio toolkit slugs through config.
3. It creates a session with MCP turned on and Composio's remote sandbox turned off. If the returned MCP endpoint has no headers, the machine fails with an error that names the MCP URL's origin and the Composio API origin, and nothing is written to the machine.
4. Otherwise the entry goes into the agent's MCP config file. `mcp_url` and `mcp_expires_at` are recorded, and `machine_tools` lists the two toolkits.
5. A week later she resumes the machine. Its horizon has passed, so a new session is created and the entry rewritten before the machine is marked ready.

Why: tool APIs, OAuth and token refresh are Composio's to maintain. The machine has one entry to write, check and rewrite. The OSS code already follows the same rules (`src/composio/box.ts`). The cost, and the open blocker: Composio's documentation says the MCP headers are the very credential that created the session, so the machine holds a project-scoped Composio credential (B-1). [pass 1]

## Context and scope

Verified on 2026-12-15 ([COMPOSIO_SESSIONS.md](indexing/COMPOSIO_SESSIONS.md)):
- sessions are opt-in to MCP;
- headers are attached only on a matching origin;
- headers carry the SDK's own credential (a project key reaches the whole project);
- **sessions do not expire**;
- `sandbox.enable: false` removes the remote workbench tools.

## Goals and non-goals

Goals:
- the brief's five Composio rules;
- a mapping between our user id and the Composio user id;
- config-driven toolkit slugs and defaults.

Non-goals (F8):
- an MCP gateway;
- tool OAuth flows of our own;
- a tool runner pool;
- Composio's git toolkits for repository access (F6).

## Decisions and rationale

### D1 — Session creation [pass 1]

Session creation:
- always passes MCP on, sandbox off, and the toolkits from D2;
- treats any of these as a failure of the machine's `configuring` step, with an error naming both origins and never a key:
  - an empty or missing `session.mcp.headers`;
  - the SDK's destination error.

The Composio API base URL is config (`composio.baseUrl`). It runs where configuration runs: the provisioner (deferred) for machines, and the edge only for connect links.

### D2 — Toolkits from grants, mapped through config [pass 1]

Enabled `tool_grants` map to Composio slugs through `composio.toolkits` (our toolkit id to Composio slug).
- A grant whose id config no longer names stops configuration with a message naming it, rather than being dropped.
- A new user is seeded with `composio.defaultToolkits`, a small set chosen in config (empty is allowed).
- The session preset (meta tools or direct tools) is config, as in the OSS code.

### D3 — Identity mapping [pass 1, pending Q7]

Our user id maps to a Composio user id in `composio_identities`: one row per user, a random opaque id, unique, never referenced by a foreign key. Composio's id never appears in any other table. This is a seventh table; the brief's "six tables" conflict is Q7.

### D4 — Horizon and resume [pass 1]

`mcp_expires_at` is the session's creation time plus `composio.sessionHorizonSeconds` (config). It is our own rotation horizon, because Composio sessions do not expire.
- On resume, a passed horizon means a new session, a rewritten entry and an updated `mcp_url`, `mcp_expires_at` and `machine_tools`, all before `ready` (P1.2 D2 step 6).
- On a running machine, the cron enqueues the same rewrite ahead of the horizon (P1.2 D6 job 4).
- The horizon bounds how long one exported credential stays on one machine, which matters because of B-1.

### D5 — Connect before configure [pass 1]

The edge's connect route returns the Composio connect link for a granted toolkit the user has not connected. When configuring finds an unconnected granted toolkit, it fails the step with the toolkit names, and the desktop shows their connect links. A machine never becomes ready with a tool that would fail; this is the OSS behavior.

## Unresolved questions and blockers

| Id | Assumption or unknown | Source or evidence gap | Affected decision / blocked work | Resolution needed |
|----|-----------------------|------------------------|----------------------------------|-------------------|
| B-1 | The headers written to the machine are the Composio credential that created the session. With a default project key, that credential reaches every user's connections in the project, and the machine's agent can read it | Composio docs, "What the MCP headers carry" | D1, D4; multi-user launch | Q17. Ask Composio whether a session-scoped credential exists; until then, a scoped project key with session execution only, and a single user |
| — | The seventh table | Brief says six | D3 | Q7 |

## Relevant cross-cutting concerns

- **Trust boundary.** The machine is a tenant-controlled environment. Anything written there must be assumed readable by the agent and by any code it runs. B-1 is that boundary failing for Composio's credential.

## Changelog
| Pass | Date | Status | Ids | Change | Rejected | Picked by |
|------|------|--------|-----|--------|----------|-----------|
| 1 | 2026-12-15 | draft | D1–D5, B-1 | First pass, Composio facts verified | D4: trust a Composio session expiry (none exists). D1: proxy MCP through the edge to hide the key (that is an MCP gateway, F8) | F5, F8 owner brief |
