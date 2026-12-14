# What the agentbase code assumes that a deployment must satisfy

**Kind:** map
**Source:** agentbase repository on GitHub, branch `main`, HEAD 4fedbf1 (2026-12-02 11:46 ART), read-only through `git show`: `package.json`, `src/api/main.ts`, `src/api/server.ts`, `src/auth/routes.ts`, `src/auth/auth.ts`, `src/worker/main.ts`, `src/worker/worker.ts`, `src/worker/maintenance.ts`, `src/storage/bootstrap.ts`, `src/sandbox/index.ts`, `src/sandbox/instabox-bake.ts`, `src/credentials/vault.ts`, `src/cli/main.ts`.
**Concerns:** which code facts P7.1 depends on (D2–D4, D6–D9, D11; B-46–B-48).
**Verdict axis:** live
**Status:** draft

**Question:** Which environment variables, processes, endpoints and behaviors does the agentbase code have today that a deployment behind a Cloudflare Tunnel on ECS must provide or work around?

## Answer in plain language

The code has two processes started with Node: an API that listens on a port, and a worker with no port. Both need a database address and a 32-byte base64 vault key. Only the worker needs the sandbox image tag and the provider keys it finds in the environment. The API serves the login page, the token routes and the session routes on one port, and holds event streams open. The worker runs one turn at a time, renews a 30-second lease, sweeps idle sandboxes every minute and reconciles every five minutes. It stops claiming on a termination signal and finishes its turn; a second signal stops it at once. [S]

Several things a deployment needs are not in the code yet: an unauthenticated liveness route, a service Dockerfile, a migrate-only step, a build-id field, and a script file the `release-check` command points to. Two behaviors need care behind a tunnel: the login throttle keys on the socket address, and the stream writes a comment line on every 150 ms poll. [S]

## Why it matters for this project

These facts set the task definitions, the health checks, the shutdown settings and the first blockers in P7.1. They also show a divergence from Phase 6: the code makes the InstaBox base snapshot in the worker at first use, where P6.1 D4 specified an operator import. [I]

## How it works

An operator runs the bootstrap command once on a machine that can reach the database. It creates the schema, a new organization and a first key, and prints the key once. The API and worker are then started with the same two secret values. A user's CLI signs in through the login page on the API's address and sends requests to it. A worker polls the database every 250 ms for a pending message, takes a lease, starts the harness in a sandbox and stores events as it reads the log. [S]

## Key findings and evidence

| Claim | Source |
|-------|--------|
| The API reads `DATABASE_URL`, `PORT` (default 3000) and `AGENTBASE_SECRET_KEY` (base64, 32 bytes); the worker reads `DATABASE_URL`, `AGENTBASE_SECRET_KEY` and, through the sandbox config, `AGENTBASE_IMAGE_TAG` | `src/api/main.ts`; `src/worker/main.ts`; `src/credentials/vault.ts`; `src/sandbox/index.ts` [S] |
| Scripts run Node directly on `.ts` files: `serve`, `worker`, `bootstrap`, `cli`, `release-check`; dependencies include `pg`, `zod`, `yaml` and the three provider SDKs; Node 22 or later | `package.json`; README [S] |
| A provider adapter exists only when its key (`E2B_API_KEY`, `DAYTONA_API_KEY`, `INSTABOX_API_KEY`) is in the environment | `src/sandbox/index.ts` [S] |
| Unauthenticated requests reach only the login, signup, token and logout routes; every other path, including an unknown one such as `/health`, answers 401 | `src/api/server.ts`; `src/auth/routes.ts` [S] |
| The login throttle uses the email and `req.socket.remoteAddress` as keys, ten failures then a 15-minute lock | `src/auth/auth.ts`; `src/api/server.ts` [S] |
| The handoff accepts only an `http` redirect to `127.0.0.1`, `localhost` or `[::1]`; the login form posts to relative paths | `src/auth/auth.ts` Handoff; `src/auth/routes.ts` [S] |
| The event stream writes `: keepalive` on every idle poll, 150 ms by default, and reads rows from the database, not notifications | `src/api/server.ts` [S] |
| The worker runs one turn at a time per process; lease 30 s, poll 250 ms, idle sweep 60 s, reconcile 300 s; on SIGINT or SIGTERM it stops claiming and finishes the turn; a second signal stops at once | `src/worker/worker.ts`; `src/worker/main.ts` [S] |
| `bootstrap` creates a new organization on every run and prints the key | `src/storage/bootstrap.ts` [S] |
| The InstaBox base snapshot is baked by the worker at first use from the Dockerfile's RUN steps, with a 30-minute limit; two workers that both bake end with one snapshot | `src/sandbox/instabox-bake.ts` [S] |
| `package.json` names `src/sandbox/release-check.ts`, which is not in the tree | `package.json`; tree listing [S] |
| No service Dockerfile exists; `image/Dockerfile` is the sandbox base | Tree listing [S] |

## Limits and unknowns

The code was read, not run. Not checked: the minimum Node 22 minor that runs `.ts` files without a flag; memory use of either process; behavior of the stream behind a proxy. The repository's recent commits (4fedbf1, e63544f) postdate the phase documents, so other differences may exist. [G]

## Research recommendation

**Recommendation:** adapt: build the missing pieces (liveness route, service image, migrate-only step, build id) in a build phase before the first deploy, and settle the InstaBox route in Q43.
**Considered:** deploy the code as is. The API cannot be health-checked and every login attempt would share one throttle key.
**Why / consequences:** a short list of small build tasks gates the deployment.
**Do not copy:** the 150 ms comment cadence as a heartbeat; it is a poll artifact.

## Technical references

### Source documentation

agentbase README on GitHub main; Phase 1–6 specs in this space.

### File map

#### P0 — read first

| File / source | What question it helps verify |
|---------------|-------------------------------|
| `src/worker/worker.ts` | Concurrency, lease and loop intervals |
| `src/api/server.ts` | Route dispatch, streaming |
| `src/auth/routes.ts` | Login page and handoff |

#### P1 — implementation detail

| File / source | When to open it |
|---------------|-----------------|
| `src/sandbox/instabox-bake.ts` | The first-use bake |
| `src/storage/bootstrap.ts` | What the first-organization command prints |

#### Skip

| Path / source | Why it is outside this question |
|---------------|---------------------------------|
| Harness parsers and tests | No deployment effect |

### See also

[`NEON_POSTGRES_FOR_THE_SERVICE.md`](NEON_POSTGRES_FOR_THE_SERVICE.md), [`ECS_FARGATE_SERVICE_BEHAVIOR.md`](ECS_FARGATE_SERVICE_BEHAVIOR.md). [P6.1](../../phase-6/PHASE6_P6.1_PREDEFINED_BASE_IMAGE.md) D4 for the operator import.
