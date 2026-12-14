# Neon Postgres for the API and worker

**Kind:** module
**Source:** Neon documentation read 2026-12-02: [connection pooling](https://neon.com/docs/connect/connection-pooling), [scale to zero](https://neon.com/docs/introduction/scale-to-zero); Rift `infra/aws/README.md` section 3 (commit 76e3c2b7153c).
**Concerns:** the database choice and connection types in P7.1 D3 (Q39); P2.1 B-5.
**Verdict axis:** live
**Status:** draft

**Question:** Which Neon connection type fits the agentbase API and worker, and what does constant polling do to Neon's idle behavior?

## Answer in plain language

Neon offers a pooled connection, through PgBouncer in transaction mode, and a direct connection. The pooled one does not support `LISTEN` and `NOTIFY`, session settings, session advisory locks or statements that cannot run in a transaction; Neon says to use the direct connection for those and for migrations. A compute scales to zero after five minutes of inactivity unless that is turned off. Rift already uses Neon in the same region, with a direct connection for lakeFS and scale-to-zero turned off for it. [S]

## Why it matters for this project

The agentbase code claims turns with a row lock inside a transaction, which a pooled connection allows. It does not use `LISTEN`, so pooled works today, and answers P2.1 B-5 for the code as it stands. It would not work for the notifications P2.1 D6 describes. A worker polling every 250 ms keeps the database awake, so scale-to-zero never saves money while a worker runs. That last point is an inference from the polling interval. [I]

## How it works

The operator stores two connection strings in Secrets Manager or keeps the direct one only on the operator's machine. The services use the pooled string. Schema changes run from the operator's machine with the direct string. [I]

## Key findings and evidence

| Claim | Source |
|-------|--------|
| The pooler runs PgBouncer in transaction mode; pooled connections do not support `LISTEN`/`NOTIFY`, session settings or prepared-statement state | Connection pooling [S] |
| Use a direct connection for migrations, backups, `LISTEN`/`NOTIFY`, session advisory locks and long analytics | Connection pooling [S] |
| The page names Fargate as a platform that scales instances up and down quickly and so benefits from pooling | Connection pooling [S] |
| A database scales to zero after 5 minutes of inactivity and wakes in a few hundred milliseconds | Scale to zero [S] |
| Rift runs on Neon in the same region as its bucket and turned scale-to-zero off for lakeFS because cold starts time out | Rift README section 3 [S] |
| The worker's claim uses `FOR UPDATE SKIP LOCKED` in a transaction and polls every 250 ms by default; no code uses `LISTEN` | `src/worker/queue.ts`, `src/worker/worker.ts` on GitHub main, HEAD 4fedbf1 [S] |

## Limits and unknowns

Neon plan limits (connections, storage, project count) were not read. RDS was not researched, because Rift documents no RDS. Cold-start cost on the first request after a quiet period was not measured. [G]

## Research recommendation

**Recommendation:** adopt Neon, pooled for the services and direct for schema work; keep scale-to-zero as Neon's default for this database and accept that polling keeps it awake.
**Considered:** RDS (no Rift precedent, more to run); a separate Neon project (cleaner billing, one more account object).
**Why / consequences:** the same vendor and region as Rift. Cost: a compute that stays on.
**Do not copy:** lakeFS's direct-connection and no-scale-to-zero rules, which come from lakeFS's own behavior.

## Technical references

### Source documentation

See the Source line.

### File map

#### P0 — read first

| File / source | What question it helps verify |
|---------------|-------------------------------|
| [Connection pooling](https://neon.com/docs/connect/connection-pooling) | What pooled connections cannot do |

#### Skip

| Path / source | Why it is outside this question |
|---------------|---------------------------------|
| Neon branching and autoscaling pages | Not used |

### See also

[`AGENTBASE_DEPLOYMENT_FIT.md`](AGENTBASE_DEPLOYMENT_FIT.md) for the code's use of the database.
