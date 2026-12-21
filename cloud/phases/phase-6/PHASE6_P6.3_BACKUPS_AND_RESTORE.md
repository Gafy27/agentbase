# P6.3 Backups and tested restore

Status: draft (2026-12-19).
Depends on: [SPEC](../../SPEC.md) §11, [P2.1](../phase-2/PHASE2_P2.1_ROUTES_AND_ADAPTERS.md), [P1.3](../phase-1/PHASE1_P1.3_SIGN_OUT_AND_DELETION.md).

## What we build

- Each User object schedules its own daily backup job. The job exports its tables to R2 as `backups/<user_id>/<date>.sqlite`.
  Sealed columns stay sealed. The Blobs adapter (R2) is added here.
- `scripts/restore.ts <user_id> <date>` loads a backup into the user's object, replacing its data, after a confirmation.
  It refuses while the user has a running turn.
- An R2 lifecycle rule deletes backups older than 30 days.
- Account deletion (P1.3) deletes the account's backups.

A backup is unreadable without the vault keys. The owner keeps those keys outside Cloudflare.

## Done when

- A staging user is backed up, the object is wiped, the restore runs, and the CLI's machine and provider tests pass again.
- The restore is written up as a runbook, and it is run once on production before launch.
