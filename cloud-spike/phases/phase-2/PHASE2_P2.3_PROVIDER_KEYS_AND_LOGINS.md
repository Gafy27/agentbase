# P2.3 Provider keys and agent logins

Status: draft (2026-12-19).
Depends on: [SPEC](../../SPEC.md) §5, §6, [P2.2](PHASE2_P2.2_VAULT.md).

## What we build

| Method | Path | Does |
|---|---|---|
| GET | `/providers` | Saved keys by provider and name. Never the secret. |
| POST | `/providers` | Runs one read-only call to check the key, then seals and saves it. |
| DELETE | `/providers/{id}` | Removes it. |
| GET | `/subscriptions` | Stored agent logins. Never the secret. |
| POST | `/subscriptions` | Stores a Claude, Codex or Grok login that the CLI sends. |

Only `e2b` is accepted for now.

## Rules

1. The CLI reads agent logins from local files and sends them once. The Worker never reads a user's disk.
2. A key that fails its check is not stored.
3. The sealed value is the only copy. Nothing about it goes to logs or other storage.

## Done when

- `agentbase provider add|list|remove e2b` passes its CLI tests against staging.
- A wrong E2B key returns 400 and leaves no row.
