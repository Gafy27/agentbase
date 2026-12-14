# P20.4 — One process

**Goal:** `src/serve/main.ts` is the only entry point. It opens one SQLite handle, serves the local API on localhost behind a token, and shuts down cleanly.

**Depends on:** P20.1, P20.2, P20.3.

## Subphases

**P20.4.1 Rewrite `src/serve/main.ts`.** It parses config with `loadConfig` (P20.2), opens the database with `migrate()` already applied (P20.1), constructs the server, and starts listening on `config.host` and `config.port`. It uses no `pg`, no `DATABASE_URL`, and no `PORT` default. Read `PORT` only as a config field.

**P20.4.2 Shared handle.** The one `Db` instance is created in `main` and passed to every module that needs it. Nothing opens a second connection.

**P20.4.3 Local token.** Every request carries the token from `config.token` in an `Authorization: Bearer` header. Compare with `timingSafeEqual`. Reject a missing or wrong token with 401 and no body detail. This is Q5.

**P20.4.4 Worker maintenance.** After P20.3.2 removes the turn path, check what `src/worker/maintenance.ts` still does. If nothing remains that the one process needs, delete it. If something does (for example, releasing expired leases), run it as an interval in `main` using `config.leaseSeconds`. Do not keep a worker loop without a job.

**P20.4.5 Shutdown.** On `SIGINT` and `SIGTERM`: stop accepting requests, wait for in-flight requests to finish, close the server, close the database, then exit. Test this with a child process in `src/serve/main.test.ts`: start it, send `SIGTERM`, and check that it exits 0 and the database file is not locked afterward.

**P20.4.6 Scripts.** In `package.json`, keep `start` (points to `src/serve/main.ts`), `cli`, `claude`, and `typecheck`/`test`. Delete `serve`, `worker`, `proxy`, `bootstrap`, `release-check` if it is no longer used.

## Done when

- `npm run start` starts, answers an authorised request on localhost, and stops cleanly on `SIGTERM`.
- A request without the token returns 401.
- `grep -rn "DATABASE_URL\|pg\b" src` returns nothing.
