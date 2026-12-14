# P20.5 — Tests on a temporary SQLite file

**Goal:** every test that touches storage opens its own temporary SQLite file. No test uses PGlite, Postgres, or a shared database. The test suite is smaller after P20.3 and says what it checks.

**Depends on:** P20.1 through P20.4.

## Subphases

**P20.5.1 One helper.** Add `src/test-db.ts` with one function, `tempDb()`. It creates a directory under `mkdtemp`, opens a `Db` on a file in it, runs `migrate()`, and returns the handle with a `close()` that removes the directory. Every storage test calls this helper and nothing else.

**P20.5.2 Convert the kept tests.** Each kept test file that used PGlite or `pg` switches to `tempDb()`. Files named in the README's rewrite list: `src/api/subscriptions.test.ts`, `src/api/connections.test.ts`, `src/api/mcp-connections.test.ts`, `src/api/install.test.ts` (if kept), `src/api/server.test.ts`, `src/session/interactive.test.ts`, `src/session/launch.test.ts`, `src/claude/*.test.ts`, `src/harness/harness.test.ts`, `src/cli/cli.test.ts`.

**P20.5.3 Delete the tests that tested deleted code.** Already covered by P20.3 for their modules. Confirm none remain with `npm test` and by listing `src/**/*.test.ts`.

**P20.5.4 Add the user-scope test.** One test per table that proves a row written for the user is returned, and that a row with a different `user_id` is not. With one user this is the guard against a query that forgot its filter.

**P20.5.5 Add the literal gate.** The test from P20.2.5 runs in `npm test`.

**P20.5.6 Remove dev dependencies.** Confirm `@electric-sql/pglite` is gone from `package.json` (P20.3.10). Nothing in `src` imports it.

## Done when

- `npm test` passes and runs no test that opens Postgres or PGlite.
- `grep -rln "pglite\|DATABASE_URL\|new Pool" src` returns nothing.
- `npm run typecheck` is green.
- The end-to-end run is `npm run start` (P20.4), then one attached `agentbase claude` run. The attach step depends on Phase 19 P19.3 and P19.5; if those are not done, record the end-to-end as blocked and stop there.
