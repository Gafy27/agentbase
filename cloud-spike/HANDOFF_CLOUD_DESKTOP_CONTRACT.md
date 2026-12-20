# Handoff: make the cloud API match the desktop app (and the CLI)

Written 2026-12-20. Branch `cloud` (pushed), staging deployed from it (Worker version `685cb553`).
Owner's decision: **the cloud changes to match the desktop/local API, not the other way round.**

SPEC §2 and §3 already say this: "Local mode … with the same API" and "API (routes shared with local mode)". The cloud was built
route by route in P2 to P7 and its reply shapes drifted from the local server's. Nothing tested the desktop or the CLI against it
beyond sign-in and a machine list (P3.1, P3.2), so nothing caught it.

## 1. What happened and where things stand

- The cloud merge was repaired this session (commit `6a9c047` on `cloud`): typecheck clean, 186 cloud tests pass, staging deployed.
  Sign-in (`agentbase login`), `tokens create` and `npm run load:check` all work against staging. 30 of 30 requests were 2xx.
- Opening the desktop app against staging then failed with two schema errors (`expected array, received object` and
  `0.sizes: Invalid input`). Those are the first two of the discrepancies below. All were **measured** by running the desktop's own
  zod schemas (`apps/desktop/src/schemas.ts`) against the cloud's real replies in the Worker test pool, except where marked
  *(read from code, not run)*.
- `servers.json` is shared by the CLI and the desktop shell. It currently has `current = staging`, signed in. Switch back with
  `node src/cli/bin.ts server use local`.

## 2. Discrepancies

### 2.1 Route parity (local API `src/api/routes.ts` against `cloud/src/routes.ts`)

23 routes are shared by method and path. Of those, most still differ in shape (2.2).

**On the local server only (missing on the cloud), 21 routes:**

| Group | Routes |
|---|---|
| ADEs | `GET /ades`, `POST /machines/:id/install-ade`, `POST /machines/:id/pair-ade` |
| Tools (Composio) | `GET /tools`, `GET /tools/catalog`, `GET /tools/connected`, `POST /tools/:id/enable`, `POST /tools/:id/connect`, `DELETE /tools/:id` |
| Sessions | `POST /agent-session`, `POST /agent-session/ssh`, `POST /agent-session/end`, `POST /agent-sessions`, `GET /agent-sessions/:id`, `POST /agent-sessions/:id/{model,cancel,end}` |
| Devices | `POST /device/poll`, `POST /device/result` |
| Git | `GET /git/repos` |
| Sign-in poll | `POST /connections/sign-ins/:id` (the cloud has it as `GET`, see 2.4) |

**On the cloud only:** `GET /agent-session/terminal` (websocket), `POST /machines/:id/sessions`, `GET /connections/sign-ins/:id`.
Plus auth, `/tokens`, `/account`, `/operator/*` and `/health`, which are cloud-only by design.

The cloud's session model (`POST /machines/:id/sessions` plus turns and events) is a different design from the local one
(`POST /agent-session`, `/agent-sessions/...`). Which one the CLI and desktop should speak is an open question (section 4, Q3).

### 2.2 Reply shapes of the shared routes (measured)

| Desktop call (`apps/desktop/src/views`) | Local reply | Cloud reply | Result |
|---|---|---|---|
| `GET /machines` | array of `{name, provider, cpu, memory_gib, state: running\|paused, kind: sandbox\|device, paired_ades[]}` | array of `{id, name, provider, timeout_minutes, state: null\|running\|paused, created_at}` | **FAIL**: `state` is `null` until a sandbox exists, and `kind` and `paired_ades` are missing |
| `POST /machines` | 201 (or 200 if the name exists), same view | 201, cloud view | **FAIL**, same fields |
| `GET /machines/:x` | by **name** | by **UUID**; a name is 404 | **FAIL** |
| `POST /machines/:x/{pause,resume}` | by name, machine view | by UUID, cloud view (`state` ok, `kind` and `paired_ades` missing) | **FAIL** |
| `POST /machines/:x/check` | by name | by UUID *(read from code)* | **FAIL** |
| `DELETE /machines/:x` | by name, **204**, no body | by UUID, **200** `{deleted:true,id}` | **FAIL**: desktop expects `z.null()` |
| `GET /sandbox-providers` | array of `{name, sizes, keyFields?}` for 9 providers | array of `{name, timeout_minutes:{min,max}}`, **e2b only** | **FAIL**: `sizes` missing (your second error) |
| `GET /providers` | bare array | `{providers:[…]}` | **FAIL** (your first error) |
| `POST /providers` | 201 `{provider,name,updated_at}` | same | OK |
| `DELETE /providers/:p?name=` | **204** | 200 `{deleted,provider,name}` | **FAIL**: `z.null()` |
| `GET /subscriptions` | bare array | `{subscriptions:[…]}` | **FAIL** |
| `GET /agents` | array `{name,label,binary,provider,apiKey,models}` | array `{name,label,binary,provider,headless}` | OK (desktop reads only the four shared fields) |
| `GET /connectors` | array; `fields` are `{name,label,secret}` objects; has `git` | `{connectors:[…]}`; `fields` are plain strings (`["base_url","username"]`); **no `git`** | **FAIL**, and once unwrapped it fails again on `fields`. With no `git`, the Repositories view filters on `c.git` and would list nothing *(read from code)* |
| `GET /connections` | bare array | `{connections:[…]}`; items match the desktop schema | **FAIL** only because of the wrapper |
| `POST /connections` | 201 `{id, connector}` | 201 `{id, connector, account}` | OK |
| `POST /connections/:c/sign-in` | `{flow, user_code, verification_uri, expires_in, interval}` | `{id, user_code, …}`: the field is `id`, not `flow` | **FAIL** *(read from code)* |
| sign-in poll | `POST /connections/sign-ins/:flow` | `GET /connections/sign-ins/:id` | **FAIL**: method differs |
| `DELETE /connections/:id` | **204** | 200 `{deleted…}` *(read from code)* | **FAIL**: `z.null()` |
| `GET /ades`, `/tools/catalog`, `/tools/connected` | arrays | **404** | **FAIL** |

Request-body differences:
- `POST /machines`: the desktop sends `cpu` and `memory_gib`. The cloud's `machineCreate` is a `looseObject`, so it **silently drops
  them**. The cloud has `timeout_minutes` (default 30) and `connection` and `image`, which the desktop form doesn't send.

### 2.3 Identity: names against ids

The local API addresses a machine by its **name** (`getMachine(db, user, c.id)` where `c.id` is the name). The cloud addresses it by
**UUID** (`user.machine(userId, id)`, `WHERE id = ?`). The desktop and the CLI both put the name in the path
(`/machines/${machine.name}/…`, CLI `machines delete <name>`). Live names are already unique per user in the cloud (`insertMachine`
returns `"taken"`), so names can be the public address with the UUID kept internal.

### 2.4 Methods and status codes

- Sign-in poll: `POST` (local, desktop) against `GET` (cloud).
- Deletes: local answers 204 with no body for machines, providers and connections. The desktop checks for `null`. The cloud answers 200 with a body.
- Machine create: local is idempotent (200 for an existing name); the cloud answers 409.

### 2.5 Features the cloud doesn't have

- **Providers:** `drivers.ts` has only `e2b`. The desktop lists 9 on the local server (including `device`, `sandboxplease`, `vercel`). A provider joins the cloud list when it passes its live test (P7.1).
- **ADEs** (T3, Orca pairing) and **Composio tools** have no cloud routes. SPEC §2 lists both as in scope.
- **Device machines** (the daemon) have no cloud routes.
- **Terminals:** the desktop opens terminals by running the `agentbase` CLI in its own pty (`src-tauri/src/pty.rs`). Against the cloud that CLI has to speak the cloud's session routes. *Not examined.*

### 2.6 The CLI has the same gap *(read from code, not run)*

`src/cli/main.ts` parses `GET /machines` with the local `MachineView` and calls `DELETE /machines/<name>`. Expect `machines list`
and `machines delete` to fail against staging the same way. `agentbase claude <machine>` and `sessions <machine>` use the local session routes.

## 3. Proposed work, in order

1. **Contract test first.** Add `cloud/test/desktop-contract.test.ts`: sign in a user in the Worker pool, seed a provider key, a machine,
   a connection and a login, call every route in 2.2, and run the desktop's own schemas (`apps/desktop/src/schemas.ts`) on the replies.
   Start it failing. Import the schemas from the desktop so the two can't drift; do not copy them. The measurement for this
   document was a throwaway test of exactly this shape.
2. **Machine addressing by name** (`:id` accepts the name; the UUID stays internal). Include the view: `name`, `provider`, `cpu`,
   `memory_gib`, `state` (null becomes `paused`, as local does), `kind`, `paired_ades`.
3. **Unwrap list replies** (`providers`, `subscriptions`, `connectors`, `connections`) to bare arrays, and update the cloud tests that pin the wrapped shapes.
4. **Local-style deletes** (204, no body) for machines, providers and connections.
5. **`/sandbox-providers`** with `sizes` (and `keyFields` where a provider has them). Decide what sizes E2B takes (Q2).
6. **Connectors**: `fields` as `{name,label,secret}` objects and a `git` flag; **sign-in** with `flow`, and `POST` for the poll.
7. **Graceful absence**: the desktop treats a 404 from `/ades` or `/tools/*` as "not available on this server" and hides those
   sections, instead of showing a schema error. This is a desktop change.
8. Re-run the desktop against staging by hand, then the CLI (`machines list|create|delete`).

Each step ends with its contract test going green. No stubbed or constant fields: a field the cloud can't know is made absent in the schema or fixed in the model, not faked.

## 4. Decisions needed from the owner

- **Q1: machine addressing.** Names as the public key (recommended, matches both clients) or keep UUIDs and change both clients?
- **Q2: sizes.** E2B takes a template and a timeout, not cpu and memory. What should `sizes` say for it (`{fixed:true}`), and should `cpu`/`memory_gib` in a create body be refused (400) instead of dropped?
- **Q3: sessions.** Does the CLI/desktop move to the cloud's `machines/:id/sessions` + turns model, or does the cloud also serve the local `/agent-session*` routes?
- **Q4: ADEs, tools, devices.** In scope for the cloud (SPEC §2) but unbuilt. Order them after the contract work?
- **Q5: providers.** Which of the other 8 providers get live-tested into the cloud next?

## 5. Other open problems (not the contract)

- **Root tests: 6 fail** (`node --test src/cli/cli.test.ts src/api/server.test.ts`, 21 pass):
  - 4 in `server.test.ts` "API tokens" (lines 323 and 346 and two more): main's hashed revocable tokens against the phase 6 branch's design. `token new` and `tokens create` both exist in `src/cli/main.ts`. Needs an owner decision.
  - `cli.test.ts` command table: actual list also has `token new|list|revoke`.
  - `cli.test.ts` provider list: the regex predates `sandboxplease` and `vercel`. The test is stale.
- **Dropped on stash restore:** `apps/desktop/src/App.tsx` (brand-header removal) and the logging tweak in `src/api/server.ts`. The stash entries `stash@{0..3}` still exist.
- **The installed `agentbase`** (`~/.local/bin/agentbase`, a package built Dec 18) predates `server`, `login`, `tokens`. Run the source (`node src/cli/bin.ts …`) or rebuild the package. The desktop's in-app **Sign in** shells out to `agentbase` on PATH, so it uses the old one until `npm link` or a rebuild.
- **WorkOS redirects** for staging must include `https://agentbase-cloud-staging.gabrielvarela0427.workers.dev/auth/callback` (default), `http://127.0.0.1:*/callback`, and `agentbase://auth/callback` for the desktop's own sign-in.
- **Latency:** `GET /machines` from a laptop to staging: p50 487 ms, p99 635 ms at 1 request/s. Unexplained. Compare with the Worker's own `ms` via `wrangler tail --env staging`.
- **Load check** has only been run at 1 request/s for 30 s with one token. The launch numbers (SPEC §14) are the owner's to set.
- **Production** has not been deployed. It needs production secrets (different values), a production WorkOS environment, the R2 bucket `agentbase-cloud-backups-production`, and a `cloud-v*` tag, which runs staging, then the live tests, then production in one pipeline (`.github/workflows/cloud-deploy.yml`).
- **Stale docs:** `apps/desktop/README.md` "Cloud (optional)" still describes the old Supabase `desktop.json` setup; the code uses `servers.json` and WorkOS.
- **Small:** unused `SELECT_TURN` in `cloud/src/user.ts`; unused `body` in `cloud/test/turns.test.ts:331`.
- **Secret hygiene:** a WorkOS test API key was printed in part into a chat session while checking the staged diff. It is `sk_test_`, never committed. Rotate it if that transcript is shared.

## 6. Reference

- Desktop schemas: `apps/desktop/src/schemas.ts`. API proxy: `apps/desktop/src-tauri/src/api.rs`. Server selection: `apps/desktop/src-tauri/src/servers.rs`.
- Local routes: `src/api/routes.ts`. Machine view: `src/storage/entities.ts` (`machineView`).
- Cloud routes: `cloud/src/routes.ts`. Handlers: `cloud/src/{machines,providers,connections,drivers,e2b}.ts`.
- Run the cloud locally: copy `cloud/.dev.vars.example` to `cloud/.dev.vars` (dot first; it is gitignored), fill in WorkOS and a vault key
  (`openssl rand -base64 32`), `cd cloud && npm run dev`, and `server add dev http://localhost:8787`. Restart after editing `.dev.vars`.
- Staging deploy by hand: `cd cloud && npx wrangler deploy --env staging`.
