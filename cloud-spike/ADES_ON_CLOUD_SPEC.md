# ADEs on the cloud: T3 Code (and Orca) as paired apps on the hosted Worker

Status: draft for handoff. Nothing here is built. Written from the code on branch `cloud` as of this commit; file paths and line numbers were checked, but re-check them before editing.

## 1. Goal

Today a person can install T3 Code (and Orca) on a local machine's sandbox and pair the desktop app with it, through the local server (`src/api/routes.ts`). The hosted Worker (`cloud/`) does not offer this. The goal is that a person using the cloud server gets the same ADE flow the local server gives:

- `GET /ades` lists the ADEs, with the desktop version on the user's computer.
- `POST /machines/:id/install-ade` installs an ADE on a machine and returns a pairing link once.
- `POST /machines/:id/pair-ade` makes a new pairing link for an ADE already installed.
- The desktop app shows the ADE section when the server answers `/ades`, and hides it when the server answers 404 (`NOT_AVAILABLE`).

Scope of this spec: T3 Code first. Orca follows the same path once T3 passes (its definition is `src/ades/orca/index.ts`).

## 2. What exists today

### 2.1 Local server (the reference implementation)

| Piece | Where | Role |
|---|---|---|
| Routes | `src/api/routes.ts` ~254–260, ~340–403 | `GET /ades`, `POST /machines/:id/install-ade`, `POST /machines/:id/pair-ade`. `adeLinkHeld` syncs logins and git, then installs or pairs. |
| Contract | `src/contract/ades.ts`, `src/contract/routes.ts` | Wire shapes. Shared by local and Worker. |
| Flow | `src/ades/core.ts` | `installService`, `pairService`, `runInstall`, `runService`, `portPublisher`, `relayFlowOf`, `restoreRelay`. Works on an `AdeOps` interface (line ~63). |
| T3 definition | `src/ades/t3/index.ts` | Artifact name, launch and pairing commands, link format, DPoP rule (`DPOP_SINCE`), relay factory. |
| T3 relay | `src/ades/t3/relay/` (`relay.ts`, `hub.ts`, `classify.ts`, `protocol.ts`) | Holds the sandbox's WebSocket only while the user is active, so the sandbox can pause. Pairs through a local relay on 127.0.0.1. Keeps state under `cfg.dataDir/relay`. |
| Logins and git | `src/ades/logins.ts`, `src/ades/git.ts` | Sync agent logins and forge credentials into the sandbox before pairing. Use `adapter.run` and `adapter.runAsRoot`. |
| Sandbox ops | `src/sandbox/adapter.ts` | Builds an `AdeOps` from a driver: `resume`, `run`, `runAsRoot`, `publishPort`, `awaitReachable`. |
| Port | `src/sandbox/port.ts` | `PortAddress` shape. A provider without `publishPort` cannot pair T3. |

### 2.2 Cloud Worker (the gap)

- `cloud/src/routes.ts` maps the three ADE routes to `notOnWorker` (lines ~73–74, 89, 147–148, 163).
- `src/contract/worker.ts` lists them in `NOT_ON_WORKER`. `cloud/src/index.ts` (line ~42) answers them 404 `NOT_AVAILABLE`.
- `cloud/src/drivers.ts` has one provider: `CLOUD_PROVIDERS = { e2b }`.
- `cloud/src/e2b.ts` implements `create`, `pause`, `resume`, `destroy`, `list`, pty handles, and `check`. A grep of `cloud/src` finds no `publishPort`, no `runAsRoot`, and no import of `src/sandbox/adapter.ts`. **Verify** what `e2b.ts` exposes for running a command before designing `run`.
- `cloud/src/terminal.ts` and `cloud/src/user.ts` already relay a pty over a hibernatable WebSocket. That is the closest existing pattern for a relay.
- `cloud/src/schema.generated.ts` (from `src/storage/schema.sql` via `scripts/sync-schema.mjs`) has `machines.paired_ades`-style state only through the shared schema. Check that `markPaired` and `pairedAdesOf` work on the Worker's store.

### 2.3 Desktop

- The desktop reads `/ades` for its list and install/pair actions. Its schemas are in `apps/desktop/src/schemas.ts`.
- `cloud-spike/HANDOFF_CLOUD_DESKTOP_CONTRACT.md` §2.5 and step 7 say a 404 from `/ades` must hide the section. That change is in the desktop, not the server.

## 3. Design decisions

### D1. Two pairing modes

T3 pairs in one of two ways, chosen by `def.relay.takes(desktop)` (`src/ades/core.ts` `relayFlowOf`, and the T3 `desktopVersion` rules):

- **Published URL.** The Worker exposes the sandbox port and returns `https://…/pair#token=…`. Simple. The sandbox stays awake while T3 holds its connection.
- **Relay.** The desktop pairs with a relay that holds the upstream connection only while the user is active. The sandbox can pause.

For the cloud, the relay has to run in the Worker (a Durable Object with hibernatable sockets), not on the user's computer. The local `RelayHub` cannot be reused as is.

**Recommendation:** ship the published-URL mode first, behind the same routes. Then add a Worker relay. The first mode must not pretend to pause the sandbox. Document that cloud T3 keeps the sandbox awake while open.

### D2. Ops per machine

Build one `AdeOps` per machine from the cloud's sandbox driver:

- `resume(id)` → the driver's resume.
- `run(id, cmd)` → run as the sandbox user, return stdout.
- `runAsRoot(id, cmd)` → run as root, or fail with a clear error if the provider has no root path. Agent37 and the local adapter already have this rule (`src/sandbox/adapter.ts` line ~42).
- `publishPort(id, port)` → E2B's published host for the port. Must return `PortAddress`.
- `awaitReachable(url)` → poll the URL over HTTP until it answers, so the link is never returned early.

Put this in one place (for example `cloud/src/ades.ts`). Do not copy the logic into routes.

### D3. Providers

Only E2B is on the Worker. T3 needs `publishPort` and `runAsRoot`. Add them to the E2B driver only after the live test passes (`npm run test:live -- e2b` in `cloud/`). Other providers are out of scope.

### D4. Logins and git

`syncAdeLogins` and `syncAdeGit` (`src/ades/logins.ts`, `src/ades/git.ts`) already take `run` and `runAsRoot` as arguments. Pass the Worker's `AdeOps` into them. Their secrets come from the user's vault (`cloud/src/vault.ts`), the same as local. No secret goes in a log line (`cloud/src/log.ts` redacts).

### D5. Holding the machine

`adeLinkHeld` holds the machine during pairing (`holdMachine`, `src/session/hold.ts`). The Worker's idle alarm must respect that hold. Check `cloud/src/user.ts` idle logic.

## 4. Work, in order

Each step ends with its contract test green on both hosts.

1. **Ops.** Implement `AdeOps` for E2B in the Worker. Unit test each method with a fake driver. Live test `publishPort` and `runAsRoot` once, by hand or with `test:live`.
2. **Routes, published-URL mode.** Replace `notOnWorker` for the three ADE routes with handlers that call `installService`/`pairService` through the Worker `AdeOps`, then `markPaired`. Use the same error mapping as local (`ConflictError`, `CauseError ade_missing`).
3. **Contract.** Remove the three keys from `NOT_ON_WORKER` (`src/contract/worker.ts`). `test/contract/scenario.ts` then exercises them on both hosts. The local host is the oracle.
4. **`GET /ades`.** Return the same list. `desktopVersion` is per user's computer, so for the cloud return `null` for each paired ADE unless the desktop sends its version. Decide and document (see Q2).
5. **Desktop.** Show the ADE section when `/ades` answers; hide it on `NOT_AVAILABLE`. Update `apps/desktop` tests in `src/schemas.test.ts` style.
6. **Relay on the Worker (later).** Port `src/ades/t3/relay/relay.ts` and `hub.ts` to a Durable Object with hibernatable sockets, reusing `classify.ts` and `protocol.ts` unchanged. Its state goes in the user's store, not a file. Keep the local relay's timing numbers from config (`ades.t3.relay`).
7. **Orca.** Same route path. Check Orca's pairing flow in `src/ades/orca/index.ts` first.

## 5. Acceptance criteria

- `GET /ades` on the cloud returns the same names and labels as local, with the same schema, and passes `src/contract` shape tests.
- `POST /machines/:id/install-ade` on a cloud E2B machine installs T3 at the desktop's version, starts it, and returns a `t3code://pair?...` link once. A second call with the same ADE returns a new link through `pair-ade`.
- The link opens in the desktop app and pairing succeeds.
- A machine with no paired ADE is unchanged. Existing cloud tests pass.
- A provider without `publishPort` (not E2B) answers 409 with a message naming the provider, the same as local.
- A failure during install leaves `adeWork` in the `failed` state for the machine and ADE, and shows the error text.
- No secret appears in logs. Logins and git credentials are written only through the sync functions.
- Desktop hides the ADE section when `/ades` returns 404 `NOT_AVAILABLE`.

## 6. Tests

- Contract: `test/contract/scenario.ts` covers the three routes on both hosts (local and Worker).
- Unit: `AdeOps` for E2B with a fake driver; route handlers with a fake `AdeOps`.
- Live: `npm run test:live -- e2b` for `publishPort`, `runAsRoot`, and a real T3 install and pair. Run this once by hand, since it costs money and creates a sandbox. Destroy the sandbox after.
- Relay (step 6): reuse `src/ades/t3/relay/relay.test.ts` and `hub.test.ts` against the Durable Object.

Run `npm test` at the repo root and `npm test` in `cloud/` before handing back.

## 7. Non-goals

- Composio tools, git forge repository listing, and device machines (separate items in `HANDOFF_CLOUD_DESKTOP_CONTRACT.md`).
- Providers other than E2B.
- Teams or sharing. Single-person accounts only (SPEC §2).
- Changing the T3 protocol, DPoP rules, or pairing link format.

## 8. Open questions

- **Q1. Which mode first?** Published URL (keeps the sandbox awake) or wait for the Worker relay? Recommendation: published URL first, with a documented cost.
- **Q2. `desktopVersion` on the cloud.** The local server reads the desktop version from the user's computer. The cloud has no such file. Options: the desktop sends its ADE version with the request, or the Worker uses a server-side pinned version from config. Decide before step 4.
- **Q3. Where does the pairing label come from?** Local uses the machine's name (`adeLinkHeld`). Keep that.
- **Q4. Relay state.** Relay keys and tokens are sealed in the user's store (per the relay header comment). Confirm the Worker's vault covers them.

## 9. Files to touch (expected)

- `cloud/src/ades.ts` (new): the Worker `AdeOps` and ADE handlers.
- `cloud/src/routes.ts`: replace `notOnWorker` for the three routes and `GET /ades`.
- `cloud/src/e2b.ts`: `publishPort`, `runAsRoot`, `run` if missing.
- `src/contract/worker.ts`: shrink `NOT_ON_WORKER`.
- `test/contract/scenario.ts`: cover the routes on both hosts.
- `apps/desktop/src/...`: hide the section on 404.
- Later: `cloud/src/ades-relay.ts` (Durable Object) and its tests.

Do not edit `src/ades/t3/relay/*` in the first pass. The local relay is the reference.
