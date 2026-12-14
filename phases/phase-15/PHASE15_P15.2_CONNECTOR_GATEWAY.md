# P15.2 A generic connector gateway: GitHub, Firecrawl and the model provider become connector definitions

Status: implemented, slices 1–6 (2026-12-03). The design is pass 1 and not reviewed; slice 7 is Later. No blockers for v1.
Extends: [P12.1](../phase-12/PHASE12_P12.1_CONNECTOR_PROXY.md) D1 (one gateway, routed by host) and D2 (a connector is a reviewed definition, not code per connector), which P12.1 specified but the code on `main` does not yet follow. Reuses P10.1 (placeholders, relay).
Prepares: [P15.1](PHASE15_P15.1_MCP_CONNECTOR_AND_SSRF_GUARD.md) slices 2–4, which must land on this core, not on the GitHub-shaped proxy. P15.1 slice 1 (the SSRF guard) has no dependency and can land first.
Depends on: P12.1 slices 1–5 as they are on `main`.
Research: code read 2026-12-03: `src/proxy/gateway.ts`, `src/proxy/proxy.ts`, `src/proxy/push.ts`, `src/worker/gateway.ts`, `src/connectors/config.ts`, `src/connectors/github.ts`, `src/storage/store.ts`, `src/storage/schema.sql`, `src/agent-spec/schema.ts`, `src/api/server.ts`, `src/cli/main.ts`.

## Design explained

Today the gateway is GitHub with two other connectors attached. `proxy.ts` has a `toolRequest` function that branches on `connector === "github"` for pushes, GraphQL, REST writes, token minting, header rewriting and the `Basic` versus `Bearer` choice. The store's `connections` table has GitHub's `installation_id` and `repositories` columns. The agent-file schema has a `github` key and a `firecrawl` key. The CLI has `connectGitHub` and `connectFirecrawl`.

This subphase makes the gateway core know nothing about any service. Each connector is a folder under `src/connectors/<name>/` with two files: a **definition** (data, parsed by zod: hosts, routes, credential kind, refusal shape, env keys, options and connection kinds) and **hooks** (the few functions that data cannot express: minting a token, inspecting a request body, building sandbox variables, deciding whether a connection covers the options). One registry file lists the folders. Adding Bitbucket, or an MCP server, is one folder and one registry line. The core does not change.

**Hardcoded today and where it goes:**

| Today | Where it goes |
|-------|---------------|
| `GIT_PATH`, `REPO_PATH`, `/api/v3/`, `/api/graphql`, `FIRECRAWL_PATH`, `APP_PATH` in `gateway.ts` | Route patterns in each definition (D3) |
| `connector === "github"` branches in `proxy.ts`: push, GraphQL, REST writes, rewrites, `Basic`/`Bearer` | Route `check` hooks, route `auth` and `rewrite` fields (D4, D5) |
| `x-access-token`, `Authorization: Basic`, `api.github.com`, `github.com` | GitHub definition (D4) |
| `MODEL_TYPES`, the three error shapes in `refuse()` | Refusal templates in each definition (D6) |
| `CREDENTIAL_HEADERS = ["host", "authorization", "x-api-key"]` | Core default plus a definition's `presentedIn` list (D5) |
| `ConnectorName = z.enum(["anthropic","github","firecrawl"])`, `hostsOf` | Registry names; no enum in core (D7) |
| `AGENTBASE_GITHUB_*`, `AGENTBASE_FIRECRAWL_*` in `config.ts` and `proxy.ts` | Each definition's env keys, zod-parsed (D7) |
| `API_VERSION`, `USER_AGENT`, `PERMISSIONS`, JWT and refresh constants in `github.ts` | GitHub's own folder (D5) |
| `planTools` with `wanted.firecrawl` and `wanted.github`; `toolEnv` with `GH_HOST`, `GIT_CONFIG_*`, `FIRECRAWL_API_KEY` | Hooks `options`, `covers` and `sandbox` (D5, D9) |
| `connections.installation_id`, `connections.repositories`, `connector_usage.repository`, `Caller.installation_id` and `scope: Scope` | `details jsonb` and `resource`, validated by the definition (D8) |
| `DEFAULT_CONNECTORS` in `session/defaults.ts` | Derived from definitions marked as defaults (D9) |
| `Connectors = z.strictObject({ github, firecrawl })` in `agent-spec/schema.ts` | A record keyed by registry names, each value checked by its definition's `options` schema (D9) |
| `/github-connects` routes, `ToolKeyAdd` literal `"firecrawl"`, `connectGitHub`, `connectFirecrawl`, `ConnectorChoice` enum | Generic connect flows keyed by connector name (D10) |

Tuning knobs that belong to the gateway as a whole stay in core config, zod-parsed with defaults: `AGENTBASE_PROXY_MAX_IN_FLIGHT`, `AGENTBASE_PROXY_REQUEST_MS` and `AGENTBASE_PROXY_RETRY_AFTER_S`.

## Goals

- **G1 —** The gateway core names no connector. No GitHub, Firecrawl, Anthropic or Bitbucket literal, and no connector-specific branch, appears under `src/gateway/`. A test enforces this (D12).
- **G2 —** Adding a connector is one folder and one registry line. The core, the store schema, the generic API routes and the generic CLI commands do not change.
- **G3 —** Every value that describes a service (host, path, env name, header, error shape, permission, scope field) is in a definition parsed by zod. A bare service literal in core is a failure.
- **G4 —** GitHub, Firecrawl and the model provider behave as they do today. The same requests are allowed and refused, and the same error bodies are sent. Existing tests change only their imports.
- **G5 —** MCP servers (P15.1) use the same core. They add one definition kind and one addressing mode, and nothing else.

## Decisions

### D1 — Layout: a core, a registry, and one folder per connector [pass 1]

- `src/gateway/core.ts`: the request pipeline. It takes a host, finds the connector, checks the placeholder, matches a route, runs the route's check, resolves the credential, applies it, relays, and records usage.
- `src/gateway/definition.ts`: the zod schema for a definition. Nothing else parses one.
- `src/gateway/match.ts`: the compiled path patterns (D3).
- `src/gateway/relay.ts`: the streaming relay and the in-flight slots, moved out of `proxy.ts` unchanged.
- `src/gateway/refuse.ts`: renders a refusal from a definition's template (D6).
- `src/gateway/registry.ts`: the only file that imports a connector folder.
- `src/connectors/github/`: `definition.ts`, `hooks.ts`, `app.ts` (the JWT and the minter, from `connectors/github.ts`), `device.ts` (the device flow), `rules.ts` (push, GraphQL and REST write rules, from `proxy/push.ts`).
- `src/connectors/firecrawl/`: `definition.ts`, `hooks.ts`.
- `src/connectors/anthropic/`: `definition.ts`, `hooks.ts` (payer choice stays in `credentials/`).

**Recommendation:** all three existing connectors move in slice 1, so the core is generic from its first commit. The model connector has the most existing tests (`proxy.test.ts`) and they are the regression guard.

### D2 — A definition is reviewed code, and the kind decides who may set a host [pass 1]

A definition is a TypeScript module that exports a value parsed by `ConnectorDefinition` (zod). Its fields:

| Field | Meaning |
|-------|---------|
| `name` | A slug (`github`, `firecrawl`, `anthropic`, later `bitbucket`). Unique. |
| `kind` | `static` (default): every host is fixed in code or in deploy env. `user-host` (P15.1 only): the upstream comes from the connection's sealed details and passes the SSRF guard. |
| `host` | The public host a sandbox reaches, named by an env key. Absent means no host, so the connector is disabled. |
| `upstreams` | A map of names to upstream URLs, each with a default and an env key. The only hosts the proxy calls (L3). |
| `deny` | Path patterns refused before any route is matched (GitHub's app and installation-token paths). |
| `routes` | The route list (D3). |
| `credential` | `sealed` (the connection's sealed secret) or `minted` (a hook mints a token). |
| `presentedIn` | Headers a placeholder may arrive in. Defaults to `x-api-key`, `authorization`. |
| `rewrite` | Headers whose upstream addresses become public addresses (GitHub: `location`, `link`). |
| `refusal` | The error body template and status-to-type map (D6). |
| `env` | The env keys, their zod types, and the process roles that may read them (D7). |
| `options` | The zod schema for the agent file's entry (D9). |
| `details` | The zod schema for the connection's stored details, and which fields may be audited (D8). |
| `connect` | `{ kind: "secret", label }`, `{ kind: "device" }`, or `{ kind: "none" }` (D10). |
| `defaults` | Options used when an agent file names nothing, or absent (D9). |
| `secretPatterns` | Token shapes the agent-file scanner should refuse (GitHub's `gh*_`). |

A `user-host` definition is the only place a host comes from data. Static connectors keep P12.1 D2 and Q85: no user or org may add a host. P15.1 reverses Q85 for the `user-host` kind only.

### D3 — Routes are declarative patterns, not code [pass 1]

A route is `{ methods, path, query?, upstream, strip?, operation, auth, resource?, check? }`:

- **path** is a literal pattern with `:name` parameters and an optional literal suffix, written `:repo(.git)?`.
- **query** is optional exact-match pairs, for example `service=git-upload-pack`.
- **upstream** names one entry of `upstreams`. **strip** removes a prefix before the upstream call (GitHub's `/api/v3`).
- **operation** is the name recorded in usage and used for the write rules. **resource** is a template that fills the usage `resource` column, for example `{owner}/{repo}`.
- **auth** is `bearer`, `{ basic: { user: "x-access-token" } }` or `{ header: "name" }`. The core builds the header; a hook never writes one.
- **check** is an optional hook (D5), run before anything is sent. A route with a check may read the body up to a limit.

The first matching route wins. Denies are checked first. No match is a 404 from the core. Patterns are compiled at startup, and a bad pattern stops the process. GitHub's current behavior is expressed as routes: `GET /:owner/:repo(.git)?/info/refs` with `service=git-upload-pack` is fetch, and with `service=git-receive-pack` is push; the matching `POST` paths are the same operations. The current `readsRefs !== (method === "GET")` rule becomes "the method is listed on the route". [pass 1]

### D4 — Credentials: the core applies, the hook supplies [pass 1]

The credential a connector uses comes from one of two places. A **sealed** credential is opened from the connection's sealed field with the vault key (the Firecrawl key, the model key). A **minted** credential comes from the `mint` hook (GitHub's installation token, scoped by the turn). The core turns that into a header through the route's `auth` field. A hook returns the token and may override `auth`; the model connector does this, because a subscription goes out as a bearer and an org key as `x-api-key` (P10.1 D5). A hook that refuses throws `ConnectorRefused` with a status, a message, and whether the connection is now broken. The core then records the break (`breakToolConnection` generalized) and sends the refusal. [pass 1]

### D5 — Hooks are the only per-connector code, and each has one job [pass 1]

A connector's `hooks.ts` exports only these, each typed in `src/gateway/definition.ts`:

- `mint(connection, scope)` → a token. Only for `credential: "minted"`.
- `check(route, request, body?)` → `ok`, `refuse` (with a message) or `more` (read on). GitHub's push, GraphQL and REST-write rules live here (`rules.ts`), unchanged in behavior.
- `options(raw)` → canonical options, for example sorted repository names. Used by the agent-file schema and by the planner.
- `covers(connection, options)` → the narrowed scope if the connection covers the options, else `null`. GitHub's repository check. Other connectors return `{}` when the connection exists.
- `sandbox(context)` → the environment for one planned connector, given its address, placeholder, connection and options. GitHub's git and `gh` settings and bot identity live here; Firecrawl's key and base address live here.

Hooks receive decrypted credentials only in memory and return no credential to the sandbox (L1). The core passes hooks only the fields the definition declares. [pass 1]

### D6 — Refusals are templates [pass 1]

`refusal` holds a JSON template with `{message}` and `{type}` placeholders, and a `types` map from status to type. The core renders it. The three current shapes are data:

- Anthropic: `{ "type": "error", "error": { "type": "{type}", "message": "{message}" } }`, with the Anthropic type names.
- GitHub: `{ "message": "{message}" }`.
- Firecrawl: `{ "success": false, "error": "{message}" }`.

A plain default, `{ "error": "{message}" }`, is the fallback for an unknown host. Each template is checked at startup: it must be valid JSON once rendered, and its one `{message}` must be present. [pass 1]

### D7 — Config is composed from definitions, and only the right process reads each secret [pass 1]

Each definition declares its env keys in zod, using today's names (`AGENTBASE_GITHUB_URL`, `AGENTBASE_GITHUB_APP_KEY`, and so on). Deploys do not change. `config.ts` composes the registry's schemas into one parsed object per process. A key marked `secret` declares the roles that may read it. The proxy alone reads the App key; the API and the worker never receive it. This keeps P12.1 L1 as a rule the parse enforces, not a convention. A `needs` rule replaces the hardcoded "`AGENTBASE_GITHUB_URL` needs the App's id and key" refinement: a definition's host key requires its listed secrets. [pass 1]

### D8 — Connection storage is generic: details and resource [pass 1]

The `connections` table keeps the generic columns: `id`, `org_id`, `user_id`, `connector`, `account`, `sealed`, `access` (the definition lists its allowed levels), `broken` and `created_at`. GitHub's `installation_id` and `repositories` move into one `details jsonb`, parsed by the definition's `details` schema at read time. `connector_usage.repository` becomes `resource`. `model_tokens.scope` stays `jsonb` and is parsed by the definition's `scope` (the `details` shape) when read. `placeholderCaller` returns `details` in place of `installation_id` and `scope`.

Migration, in `schema.sql` style: add `details` and `resource`, backfill from the old columns, then drop the old columns in a later slice once the backfill has run on every environment. `ConnectionAccess` stays a generic enum, and its allowed values come from the definition. [pass 1]

### D9 — The agent file, defaults and the planner are generic [pass 1]

- `connectors` in the agent file is a record keyed by registry names. Each value is checked by that connector's `options` schema. The YAML shape does not change: `connectors: { github: { repositories: "*", access: read }, firecrawl: {} }` still parses. An unknown name is an error that lists the known names. Existing schema tests should pass unchanged.
- `DEFAULT_CONNECTORS` is derived from the definitions that declare `defaults`. Today those are GitHub and Firecrawl, so the default is unchanged.
- `planTools` iterates over the names the turn wants, asks each connector's `covers` hook, and keeps the rule "one connection per connector per turn; the others are named as skipped". That rule is already generic, and it stays so. `toolEnv` becomes the connector's `sandbox` hook. [pass 1]

### D10 — Connect flows are generic routes and a generic CLI [pass 1]

- `GET /connectors` lists the registry names and their connect kinds, so the CLI needs no list of its own.
- `POST /connections` accepts `{ connector, scope, key }` for any `secret` connector. The hidden prompt label comes from the definition.
- `POST /connect/:connector` starts a `device` flow and returns the verification address and code. `POST /connect/:connector/:id` polls it and completes it. Its fields are generic: a `device` flow returns `{ user_code, verification_uri, ... }`, and the CLI prints them.
- The old `/github-connects` paths stay as aliases for one release. P13.1 installs the CLI globally, so an older CLI may still call them.
- `agentbase connect <name>` and `agentbase connect list` dispatch on the connect kind. `connectGitHub` and `connectFirecrawl` are removed; `disconnect` is unchanged.
- The audit line records the connector, the scope, the account and the definition's audit-safe details fields. It never records a URL, a secret or a header value (L7). [pass 1]

### D11 — Addressing: one host per connector, with an optional connection in the path [pass 1]

The default `host` addressing is P12.1's: the request's host picks the connector, and the placeholder's connector must match it (L2). P15.1 needs a second mode: one host shared by many MCP connections, with the connection in the path (`mcp/<connection id>`). The core gets an `addressing: "host-and-connection"` option, and the path id must equal the placeholder's connection. This mode lands with P15.1 slice 3, not in this subphase; this subphase only names it so the definition schema allows it. [pass 1]

### D12 — Proof that the core is generic [pass 1]

Four kinds of test, all in the slice that introduces the part they check:

1. **Existing tests** for the gateway, the proxy, push rules and the worker's gateway pass with only import paths changed. The same requests are allowed and refused, with the same bodies (G4).
2. **Definition conformance**, run over every registered definition: it parses; no two routes on one connector match the same method and path; denies apply before routes; every upstream has a default or an env key; every refusal template renders; every `needs` refers to a declared key.
3. **A no-name test**: no file under `src/gateway/` contains a registered connector name, or any of the strings `github`, `firecrawl`, `anthropic`, `bitbucket`, `x-access-token`, `api.github.com`. It is a text scan, and it fails the build when a name leaks into the core (G1).
4. **An example connector**: a test-only connector in `src/gateway/` test fixtures, with a static host, one route and one sealed credential, is registered and routed end to end. It needs no change to the core (G2).

### D13 — Build slices [pass 1]

Each slice ships alone and leaves the system working, and each is a refactor until slice 5.

| Slice | Contents | Result |
|-------|----------|--------|
| 1 | Core, definition schema, match, relay, refusal; GitHub, Firecrawl and the model provider moved into definitions with hooks; `proxy.ts` becomes a thin server; no store or agent-file change | Same behavior; the core names no connector (G1, G4) |
| 2 | Env composition from definitions, the secret roles, and the `needs` rule; `config.ts` loses its named keys | Deploys unchanged; the App key is read only by the proxy (D7) |
| 3 | Store: `details` and `resource` columns with a backfill; `placeholderCaller` returns `details`; the old columns dropped in a later migration | Connections are generic at rest (D8) |
| 4 | Agent file record and `options`; derived defaults; `planTools` and `toolEnv` through `covers` and `sandbox` | The planner names no connector (D9) |
| 5 | `GET /connectors`, generic connect and connection routes, the generic CLI, aliases kept | A new connector needs no API or CLI code (D10) |
| 6 | The conformance and no-name tests and the example connector (D12) | The claim G2 is tested, not just stated |
| 7 | Later: the model provider's refusal and payer hooks checked against a live provider; the old aliases removed in the release after the CLI is bumped | Cleanup |

**Hand-off to P15.1:** after slice 4, P15.1 slices 2–4 add the `user-host` kind (D2), the `host-and-connection` addressing (D11) and the MCP definition. Its route is one catch-all `:rest*` route with `auth: { header: ... }` taken from the connection's details. P15.1 D4's guard runs in the core for any `user-host` definition, so a future connector that takes a URL gets the same protection.

**Hand-off to Bitbucket (a later subphase):** its definition is static, with hosts fixed in code. Its auth needs a basic credential whose user is the account email, not a constant, so the `basic.user` field must be able to read from the connection's details. Confirm Bitbucket Cloud's current token format and scopes when that subphase starts; this subphase does not depend on it.

## Implementation (2026-12-03, slices 1–6)

Where each part lives: the core in `src/gateway/` (`core.ts`, `definition.ts`, `match.ts`, `relay.ts`, `refuse.ts`, `config.ts`), one line per connector in `registry.ts`, and each connector in `src/connectors/<name>/` (`definition.ts` for data, `hooks.ts` for functions; GitHub also `app.ts`, `device.ts` and `rules.ts`). `src/proxy/proxy.ts` is a thin server over the core. D12's four tests are `src/gateway/conformance.test.ts` and `src/gateway/example.test.ts`, and `src/api/connections.test.ts` covers the generic connect routes.

Where the build departs from the draft, and why:

- **D3 grammar.** `:name`, `:name(.lit)?` and a trailing `*name` (any remainder). Denies use the same grammar. A REST path has overlapping routes by design (a repository route names the resource, a catch-all takes the rest); conformance rejects only identical keys.
- **D4, D5.** A minted credential is `{ token, slot, auth? }`: the hook names the concurrency slot and may change the header, so the core has no connector-specific slot rule. A refusal is `ConnectorRefused(status, message, breaks?)`. Hooks are built once per process from that process's env (`hooks(env)`), so the minter cache is per proxy instance.
- **D7.** `needed` on an env entry replaces a `needs` list: the key is required when its host is set, for each role that reads it. The App's private key is `roles: ["proxy"]`.
- **D8.** `connections.details` and `connector_usage.resource` are added and backfilled. The old columns (`installation_id`, `repositories`, `connector_usage.repository`) are no longer written, and are dropped in slice 7. Known debt: `repository_count` in the connection view reads `details -> 'repositories'` in store SQL, a GitHub key outside the gateway.
- **D9.** `Connectors` is a record keyed by registry names; an unknown name lists the known ones. The canonical form is the `options` hook. The GitHub token shape moved from the scanner into the GitHub definition, and connector shapes are checked before the generic ones.
- **D10.** `POST /connect/:connector/:flow` polls with no body and finishes with a choice `{ group, items, access }`. The `/github-connects` paths stay as translations of the same flow (Q-A: kept). The CLI's `connect <name>` reads the kind from `GET /connectors`. Its access column now shows for every connection, so a Firecrawl row reads `read`.
- **Usage.** A model connector keeps `model_usage` (`meter: "model"`); the other connectors write `connector_usage`. A forwarded query string now reaches GitHub's GraphQL path, which takes none; before, it was dropped.
- **D12.3.** The no-name scan covers every file under `src/gateway/` except `registry.ts`, the one file that names the connector folders (D1).

Changes made with P15.1 (2026-12-03), recorded here rather than edited into the decisions above:

- **D2, D11: `kind` and `addressing` landed in P15.1's Step 0, not in P15.1 slice 3.** D11 said the `host-and-connection` mode would land with P15.1 slice 3. The core needed it at once to check a placeholder's connection on a shared host, so it went in first. Static routing is unchanged; the only existing assertion edited is the connectors list, which gained `mcp`.
- **D2: a user-host route names no upstream and no auth.** The route's `upstream` and `auth` are optional in the schema; `checkDefinition` requires them for a static connector and forbids them for a user-host one.
- **D8, D10: an `upstream` connect kind.** A connector with `connect: "upstream"` takes `input` (zod), a `store` hook that makes the stored shape, and `fields` (listed on `GET /connectors`). The CLI prompts for the listed fields, and hides the secret ones. This is the generic path for an address-and-header connection, so the CLI needs no connector-specific code.
- **D5, D9: `stripResponse`, `perTurn`, `servers`.** Response headers a user-host connector never relays; `perTurn: "all"` wires every usable connection; a hook that names the servers a harness is given.
- **D7: `messages.refused`** is an optional message sent when the upstream refuses the token.

## Security and trust

- **L1 —** The core names no connector, and a sandbox still holds only a placeholder and an address. Hooks return no credential to the sandbox.
- **L2 —** A placeholder works only on its connector's host, for its routes, while its message runs. The check is the same for every connector.
- **L3 —** The core calls only a definition's declared upstreams, applies the route's `strip` and no other rewrite, and never follows a redirect.
- **L4 —** The core rewrites only the headers a definition lists in `rewrite`, and only addresses that name a declared upstream.
- **L5 —** A refusal body, usage row, audit line or error holds no credential, no `user-host` URL, no query string and no header value (P15.1 L7).
- **L6 —** Definitions are reviewed code. Nothing in the database can name a host, a route or a credential kind, except a `user-host` connection's details, which the SSRF guard checks (P15.1 D4).
- **L7 —** The read-only and write checks of GitHub keep their behavior. They move into `rules.ts` and gain no new allowance.

## Unresolved questions

- **Q-A —** Keep the `/github-connects` aliases for one release (recommended), or remove them in the slice that adds the generic routes? Recommended: keep them, since the global CLI may lag.
- **Q-B —** Rename `connector_usage.repository` to `resource` in slice 3 (recommended), or keep the old name and add `resource` beside it? Recommended: rename after the backfill is verified.
- **Q-C —** Does the model connector move in slice 1 (recommended, so the core is generic from its first commit), or in a later slice behind its own flag? Recommended: slice 1, with `proxy.test.ts` as the guard.

## Later

- A definition loaded from a file or a database. Not needed while every connector is reviewed code.
- Per-connector rate limits in the definition. The current in-flight limit stays global.
- Read-only tool filtering for MCP servers (P15.1 Later).
- Sharing one definition across several hosts (for example GitHub Enterprise Server).

## Changelog

| Pass | Date | Status | Ids | Change | Rejected | Picked by |
|------|------|--------|-----|--------|----------|-----------|
| 1 | 2026-12-03 | draft | D1–D13, G1–G5, L1–L7, Q-A–Q-C | First draft. Turns P12.1 D2 into a definition schema, a registry and hooks; moves every service literal out of the core; generic connection storage and agent-file options; generic connect flows and CLI; P15.1 built on the same core. | An ad hoc per-connector module without a schema. A second proxy service for MCP (P12.1 D1 option A stays). Storing definitions in the database. | owner, request of 2026-12-03 |
| 2 | 2026-12-03 | implemented (slices 1–6) | D1–D12, G1–G5, L1–L7 | Built as above: the core, the registry, three connector folders, the generic store, planner, API and CLI; slice 7 (drop the old columns, remove the aliases) is Later. | Q-A's removal of the aliases in this release (kept for one release). | owner, request of 2026-12-03 |
