# P20.1 — Schema and store on `node:sqlite`

**Goal:** the store runs on one SQLite file through `node:sqlite`, with one user row and every query filtered on `user_id`. Each row read from the file is parsed by zod.

**Depends on:** P20.2 (the file path and any limits come from config).

## Subphases

**P20.1.1 Check the runtime.** `node:sqlite` needs Node 22.5 or later. Record the version the repo pins (`.nvmrc` or `engines`) and fail `init` with a clear message on an older Node. No `pg`, no PGlite.

**P20.1.2 Write the final `src/storage/schema.sql`.** Write the file in its final shape here, not in P20.3, so the schema is correct once and only the code is deleted later. Keep only:
- `users` (one row, created by `init`)
- `machines` (gains `harness_session_id`, D8)
- `sandbox_connections`, `subscriptions`, `connections`, each with `user_id`

Each table uses `TEXT` for ids and timestamps (ISO-8601, `strftime` default), `INTEGER` for booleans, `BLOB` for sealed values, and `TEXT` for JSON. Drop every Postgres feature listed in the README. Use `CREATE TABLE IF NOT EXISTS` so `migrate()` can run on every start.

**P20.1.3 Adapter behind the existing `Db` interface.** In `src/storage/store.ts`, implement the `Db` interface on `DatabaseSync`. The adapter does four things: `prepare` and run with `?` placeholders (replace `$1`-style), `transaction(fn)` as `BEGIN IMMEDIATE` / `COMMIT` / `ROLLBACK`, `PRAGMA foreign_keys = ON`, and `journal_mode = WAL`. Nothing else goes in the adapter.

**P20.1.4 `migrate()` and `init`.** `migrate()` executes `schema.sql` inside one transaction. `init` calls `migrate()`, then `INSERT OR IGNORE` the single user row, then writes the config file (P20.2.3). Running `init` twice changes nothing.

**P20.1.5 Rewrite the queries.** Replace every `org_id` with `user_id` and add the filter to every query. Replace `ON CONFLICT ... WHERE` upserts with plain statements. Replace `FOR UPDATE SKIP LOCKED` with a transaction, because one process claims turns (D5). Delete org-scoped helpers outright; do not keep them behind a flag.

**P20.1.6 Zod on each row.** In `src/storage/entities.ts`, one zod schema per table. Every read goes through `Row.parse(raw)`. A row that fails the schema throws; it is not coerced. A value with no schema is not read (D3).

**P20.1.7 Store test on a temporary file.** `src/storage/store.test.ts` opens a file under `mkdtemp`, runs `init`, writes and reads one machine, checks that a second `init` is a no-op, and checks that a bad row throws on read. No PGlite.

## Done when

- `npm test -- src/storage` passes against a temporary file.
- `grep -rn "org_id\|pg\b\|\$1" src/storage` returns nothing.
- `schema.sql` lists only the five kept tables above (`users`, `machines`, `sandbox_connections`, `subscriptions`, `connections`), with `user_id` on every table except `users`.

## Notes

- Doing the schema cut here means P20.3 only deletes code. Do not keep chat tables in the schema "until P20.3"; the README's order would otherwise leave a broken schema between steps.
