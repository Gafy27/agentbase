# P15.1 An MCP connector through the tool gateway, with an SSRF guard

Status: implemented, slices 1–6 (2026-12-03), architecture pass 3. Built on P15.2 slices 1–6 and its Step 0 (the `kind` and `addressing` fields). Not reviewed. Where the build departs from the decisions, see Implementation.
Extends: [P12.1](../phase-12/PHASE12_P12.1_CONNECTOR_PROXY.md) (gateway, placeholders, connections); [P14.1](../phase-14/PHASE14_P14.1_SESSIONS_WITHOUT_AGENTS.md) D5 (automatic connections).
Reverses (not edited there): P12.1 D2 and Q85 (no user or org may add a host the proxy calls). The stored upstream is still never sent to the sandbox.
Depends on: P14.1 slices 1–2.
Research: [where a session depends on its agent](../phase-14/indexing/CURRENT_CODE_STATE.md).

## Design explained

MCP servers become connections. A person or org adds an upstream URL and one sealed header. Every session of that person or org gets it automatically. The sandbox sees only a gateway address and a placeholder, never the URL or the header. Because the URL comes from a user, a guard blocks private, loopback, link-local and metadata addresses when the URL is added and on every request. [pass 2]

## Goals

- **G1 —** A person or org adds an MCP server as a connection and every session gets it. [pass 2]
- **G2 —** The sandbox never holds the URL, the header or a credential. [pass 2]
- **G3 —** A user-supplied URL cannot reach a private, loopback, link-local or metadata address, through DNS or a redirect. [pass 2]
- **G4 —** A missing or broken MCP connection is skipped, not a failed turn. [pass 2]

## Decisions

### D1 — One sealed blob holds the URL and the header

[pass 3] The sealed blob is `{ url, header: { name, value } }`, parsed by `UserHostStored` in the core, so a stored URL is https with no user name or password. `details` is `{ host }` and nothing else. The account is the connection's name.

The connection stores the URL, the header name and the header value together, sealed. The list shows the host only, never the full URL, because a URL can carry a secret. The URL must be https, with no userinfo. The header name must be a normal HTTP header and must not be one the gateway owns (host, content length, transfer encoding, connection, or cookie). The value must not contain a line break. Authorization and API-key headers are allowed, because the gateway sets them after dropping whatever the client sent. Scope rules follow P12.1: a personal connection is its owner's; an org connection is added by an owner or admin. [pass 2]

### D2 — One host and a path that names the connection

[pass 3] The routes are `/mcp/:connection` and `/mcp/:connection/*rest`, for GET, POST and DELETE. The target is the stored URL exactly: the client's extra path and query are dropped. The gateway address is the definition's `AGENTBASE_MCP_URL`. The definition has no upstream env key, so `host` here names only that address (P15.2 Step 0).

The gateway serves MCP on one new host. The path is exactly mcp/, then the connection id. Extra path and the client's query string are dropped, so the upstream is always the stored URL. The path id must match the placeholder's connection, or the request is refused. POST, GET and DELETE pass through (streamable HTTP uses all three). Adding the host at the edge is a deploy step, not part of this design. [pass 2]

### D3 — A placeholder per MCP connection per turn

[pass 3] The definition sets `perTurn: "all"`, so the planner wires every usable connection, each with its own placeholder, and the notice reads `mcp: connected, 2 servers`. A shared sandbox takes the org's connections only (L6).

The turn mints one placeholder per MCP connection, bound to that connection and the MCP host, and only while the message runs. The gateway checks that a personal connection belongs to the person whose turn is running. [pass 2]

### D4 — The SSRF guard

One module, used by the API and the proxy. It blocks private, loopback, link-local and cloud-metadata addresses, in IPv4 and IPv6, including mapped forms, and names such as localhost and metadata. [pass 2]

The API resolves the host and refuses a blocked address when the connection is added. The proxy checks again on every request, including after DNS, and checks IP literals itself. Redirects are refused, so a later hop is never followed. Tests inject the resolver; they do not need live DNS. [pass 2]

### D5 — Relay rules

The relay streams both ways and does not read bodies, as in P12.1. An upstream redirect becomes a failure and is not followed. Upstream auth challenges and cookies are stripped. The gateway applies the sealed header after dropping the client's; the client cannot supply it. A 401 or 403 marks the connection broken, so later turns skip it and the list shows it; saving the connection again clears that mark. Usage records the connector, status and sizes, never the URL. [pass 2]

### D6 — Wiring into the harness

[pass 3] The harness is given each server as `{ name, url, headers }`: the gateway address with the connection id, and `Authorization: Bearer <placeholder>`. Each server's tools are also allowed (`mcp__<name>`), because the harness denies unlisted tools when nobody is there to answer. A deny rule from the automation still applies.

For each planned MCP connection, the worker gives the harness the gateway address and a placeholder in an Authorization header. A missing or broken connection is skipped, with a notice, as in P14.1. [pass 2]

### D8 — API and CLI

Adding a connection takes a name, a URL, a header name and a hidden header value, and a personal or org scope. The list shows connector, scope, name, host and whether it is broken. Disconnect is unchanged. The audit line holds the name, scope and host, never the URL or the header value. [pass 2]

### D9 — Build slices

1. The guard and its tests.
2. Store and API for the MCP connection.
3. The gateway route, placeholder and relay.
4. Wire MCP into the session (automatic, like Phase 14) and the CLI. Add the gateway host as a deploy step.

A read-only tool filter is Later. [pass 2]

## Security and trust

- **L1 —** The sandbox holds a placeholder and a gateway address; it never holds the URL or the header. [pass 2]
- **L2 —** A placeholder opens one connection, only on the MCP host, and only while its message runs; the path id must match. [pass 2]
- **L3 —** Guard checks happen at add time and on every request, including after DNS and for IP literals; redirects are refused. [pass 2]
- **L4 —** The API and the proxy both use the same guard for user-supplied URLs. [pass 2]
- **L5 —** Tool output and tool descriptions are untrusted input to the model. The sandbox has no real credential; data can still leave through a tool's arguments to a server the person connected. [pass 2]
- **L6 —** Org MCP connections are added by an owner or admin; a personal one is its owner's and is not used in a shared sandbox. [pass 2]
- **L7 —** Audit, usage and errors never hold the URL, the header value, a query string or a token. [pass 2]

## Implementation (2026-12-03, pass 3)

Where each part lives: the guard in `src/gateway/ssrf.ts` (zod policy, injected resolver); the core's user-host route and relay rules in `src/gateway/core.ts` and `relay.ts`; the definition in `src/connectors/mcp/` (`definition.ts`, `hooks.ts`); the store and API in `src/storage/store.ts` and `src/api/server.ts` (`POST /connections`, `addUpstream`); the planner and turn wiring in `src/worker/gateway.ts` and `turn.ts`; the CLI in `src/cli/main.ts`.

- **Slice 1, the guard.** `src/gateway/ssrf.test.ts`: refused IPv4 and IPv6 ranges, mapped, compatible, NAT64 and 6to4 forms, names, IP literals without DNS, and a name whose later answer is private.
- **Step 0 (P15.2).** `kind` and `addressing` are on the definition; `host-and-connection` refuses a path connection other than the placeholder's. Static routing is unchanged: the existing tests pass, and the only edit to an existing assertion is the connectors list, which gained `mcp`.
- **Slice 3, store and API.** Adding takes a name, a URL, a header and a value, with a personal or org scope. The guard runs at add time, and nothing is sealed when it refuses. The list shows the host. The audit line holds scope, name and host. `src/api/mcp-connections.test.ts`.
- **Slice 4, core.** The address is checked on every request and the request goes to the checked address (a pinned lookup). A redirect is a 502. A 401 or 403 is sent as a refusal and marks the connection broken. Upstream auth challenges and cookies are removed from the answer. The client's copy of the sealed header is dropped. `src/connectors/mcp/gateway.test.ts`.
- **Slice 5, planner and turn.** `perTurn: "all"`, one placeholder per connection, `servers` for the harness. `src/worker/gateway.test.ts` and `worker.test.ts`.
- **Slice 6, CLI and list.** `GET /connectors` lists the fields a connector takes (the value marked secret), and the CLI prompts for them, hiding the secret ones. Connecting needs a terminal. `connect list` shows a server by its host.

**Deviations from the spec, and why:**

1. **`host` is kept for the gateway address.** The spec says `host` is absent for a user-host definition. The definition has no upstream env key, but the sandbox still needs one shared gateway address (D2), so `AGENTBASE_MCP_URL` remains the `host` key.
2. **Allow rules for wired servers.** The harness denies any tool that is not allowed, so a wired server would have no usable tools. The turn adds `mcp__<name>` to the allow list. The automation's deny rules still apply.
3. **Guard lists beyond the spec's names.** The blocked ranges include CGNAT (100.64/10), documentation, Teredo and discard ranges. Names include the suffixes `.localhost` and `.internal`. All of them are zod defaults in `GuardPolicy`.
4. **The request is pinned, not just checked.** The address the guard passed is the one connected to (a `lookup` on the request). This closes the window between a check and a connect.
5. **A 401 or 403 keeps its status** and sends the connector's refusal message, not the upstream body. A redirect is a 502 and does not break the connection.
6. **The CLI is generic.** The fields are listed by the service (`fields` on `GET /connectors`), so a new upstream connector needs no CLI change.
7. **A pre-existing CLI bug fixed.** The key path of `connect <name>` parsed the reply with the connection schema, which requires `account`. The reply for a key has no account, so the path would have failed. It now parses the reply it gets.

**Not verified here:** a real MCP server, live DNS, the TLS path of the default opener (tests inject the opener and use a local stand-in), streaming responses under the relay, and the Codex harness's rendering of the servers (only the Claude Code command is checked). The gateway host `AGENTBASE_MCP_URL` must be set on the worker and the proxy at deploy; until then the server is skipped with a notice.

## Later

- Allow only tools marked read-only, once there is a way to ask a person before a write.
- An opt-out so a connection is not wired automatically.
- Following redirects, with the same guard on every hop.
- OAuth MCP servers, and the legacy HTTP+SSE transport.
- Pinning tool descriptions.
- A review of each MCP server's terms for holding a token on a person's behalf.

## Changelog

| Pass | Date | Status | Ids | Change | Rejected | Picked by |
|------|------|--------|-----|--------|----------|-----------|
| 1 | 2026-12-02 | draft | D1–D9, G1–G5, L1–L7, Q123–Q128, B-112–B-116 | First draft. | | owner, request of 2026-12-02 |
| 2 | 2026-12-02 | draft | D1–D6, D8–D9, G1–G4, L1–L7 | Rewritten short: same v1 goal, fewer requirements, a four-step build order, and a Later list. | Q123–Q128 and B-112–B-116 retired. D7 (allow only tools marked read-only) and G5 moved to Later: v1 allows the tools of a server the person or an admin added. Also dropped from v1: an opt-out flag, following redirects, and a long test catalog. | owner, t523u–t525u |
| 3 | 2026-12-03 | implemented (slices 1–6) | D1–D6, D8–D9, G1–G4, L1–L7 | Built as above. D1 (sealed shape and details), D2 (routes and target), D3 (`perTurn: "all"`), D6 (servers and allow rules) and D8 (fields, hidden secret, host in the list) are pinned to what was built. Step 0 of P15.2 (`kind`, `addressing`) is in P15.2. | The "absent host" reading of Step 0 (D2 deviation 1); the list of blocked names beyond the spec (deviation 3). | owner, request of 2026-12-03 |
