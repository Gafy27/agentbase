# P6.1 Environments, deploys and key rotation

Status: draft (2026-12-19).
Depends on: [SPEC](../../SPEC.md) §3, §5, §11, [P1.1](../phase-1/PHASE1_P1.1_WORKER_AND_SIGN_IN.md), [P2.2](../phase-2/PHASE2_P2.2_VAULT.md).

## What we build

- `staging` and `production`, each with its own WorkOS environment, Durable Object namespace, R2 bucket, vault keyring and
  Composio key, if any. Settings are set per environment, not shared.
- Production deploys only from a tag, through CI, and only after the staging live tests pass for that commit.
- Key rotation: a job in each User object walks its sealed rows in batches and re-seals any row whose `key_id` is not
  `VAULT_KEY_ID`. When no row names an old key, that key can be removed from `VAULT_KEYS`.

## Rules

1. A staging token returns 401 on production, and the reverse.
2. No provider key is shared between users or environments. Each user's object holds only its own keys.
3. Rotation is tested on staging by rotating its key once.

## Done when

- A staging token returns 401 on production.
- After rotating staging's key, every saved secret still opens, and every row names the new key.
- A production deploy from a commit that has no tag does not run.
