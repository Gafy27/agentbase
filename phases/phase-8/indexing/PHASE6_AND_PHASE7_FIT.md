# How org-stored provider keys change Phase 6 and Phase 7

**Kind:** map
**Source:** [P6.1](../../phase-6/PHASE6_P6.1_PREDEFINED_BASE_IMAGE.md) D4, D7, D8 and B-33; [P7.1](../../phase-7/PHASE7_P7.1_ECS_DEPLOYMENT_BEHIND_RIFT_TUNNEL.md) D4, D11, Q43 and Q44; agentbase code on GitHub main, HEAD 4fedbf1, `src/sandbox/instabox-bake.ts`; [InstaBox TypeScript SDK](https://instabox.sh/docs/reference/sdk) and [InstaBox API keys](https://instabox.sh/docs/security/api-keys), read 2026-12-02.
**Concerns:** P8.1 D8, D9 and Q51; the effect on P7.1 Q44 and P6.1 B-33, without editing those specs.
**Verdict axis:** live
**Status:** draft

**Question:** If provider keys move from worker environment variables and Secrets Manager into org-stored connections, what still needs a key in Phase 6, and what should Phase 7 stop injecting into the tasks?

## Answer in plain language

Phase 7's draft would put `E2B_API_KEY`, `DAYTONA_API_KEY` and `INSTABOX_API_KEY` in Secrets Manager and inject them only into the worker task (Q44). Once the worker loads an organization's key from Postgres, those Secrets Manager entries are no longer required for serving sessions. The API and the worker still need `AGENTBASE_SECRET_KEY`, which they already use for subscription tokens: the API to seal a new provider key, the worker to open one. The API holds a provider key in memory only during add. It still does not create or destroy a sandbox. [S]

Phase 6 still needs a provider key, because publishing and cleaning up the base image are provider API calls. On InstaBox, `snapshot import` and `createSnapshot` need `images:write`, and deleting an old tag needs `images:delete`, which a running-sandbox key does not have to have. P6.1 B-33 is still open: which InstaBox credential the import uses. The code on main also bakes the InstaBox base snapshot in the worker at first use, which likewise needs `images:write`; that path is already in tension with P6.1 D4's operator import (P7.1 Q43). [S]

## Why it matters for this project

Moving keys into Postgres is not enough to retire every provider credential. Someone still publishes images. Mixing that privileged key with every organization's running-sandbox connection would grant customer keys snapshot-write rights they do not need. Keeping a named publish connection, or a one-off key only on the operator's machine, avoids that. [I]

## How it works

A customer adds a running-sandbox connection with the three InstaBox run scopes, or the E2B or Daytona equivalent. The worker uses that connection for create, resume, pause and destroy. An operator who publishes a new `agentbase-<tag>` image uses a different key, either a named connection that includes image-write (and image-delete) scopes, or a key that never leaves the operator's machine. The ECS task definitions list the database URL and the vault key, and they do not list provider keys. [I]

## Key findings and evidence

| Claim | Source |
|-------|--------|
| P7.1 D4 would store the three provider keys in Secrets Manager and give them only to the worker; Q44 asks the owner to confirm that split | [P7.1](../../phase-7/PHASE7_P7.1_ECS_DEPLOYMENT_BEHIND_RIFT_TUNNEL.md) D4, Q44 [S] |
| The API and the worker already read `AGENTBASE_SECRET_KEY` for subscription tokens | `src/api/main.ts`; `src/worker/worker.ts`; [P7.1](../../phase-7/PHASE7_P7.1_ECS_DEPLOYMENT_BEHIND_RIFT_TUNNEL.md) D4 [S] |
| P6.1 D4 publishes the image on each provider; InstaBox import, E2B template build and Daytona snapshot creation all need a provider credential | [P6.1](../../phase-6/PHASE6_P6.1_PREDEFINED_BASE_IMAGE.md) D4 [S] |
| P6.1 B-33: which InstaBox credential `snapshot import` needs; the owner said the importer needs the image-write scope | [P6.1](../../phase-6/PHASE6_P6.1_PREDEFINED_BASE_IMAGE.md) B-33 [S] |
| InstaBox `images:write` is `createSnapshot`; `images:delete` is `deleteSnapshot`; import also needs `images:write` according to the migrate guide and P6.1 B-33 | [TypeScript SDK](https://instabox.sh/docs/reference/sdk); [P6.1](../../phase-6/PHASE6_P6.1_PREDEFINED_BASE_IMAGE.md) B-33 [S] |
| The worker bakes the InstaBox base snapshot at first use, which calls `createSnapshot` | `src/sandbox/instabox-bake.ts`, HEAD 4fedbf1; P7.1 Q43 [S] |

## Limits and unknowns

P6.1 B-33 remains open and is owned by P6.1; Q51 is only a proposal. Q43 (operator import versus worker bake) is owned by P7.1 and is also open. E2B template-build and Daytona snapshot-create permission names were not listed here (B-58). No AWS change was made. [G]

## Research recommendation

**Recommendation:** adapt Phase 7 so Secrets Manager no longer holds provider keys, and keep Phase 6 image publish on a named connection or a one-off operator key with the extra scopes.
**Considered:** giving every customer connection `images:write` (more privilege than a running sandbox needs); leaving provider keys in the worker task as well as in Postgres (two sources of truth).
**Why / consequences:** session traffic no longer needs provider keys in the task definition. Cost: image publish stays a separate, privileged path.
**Do not copy:** P7.1's assumption that the worker task must be injected with `INSTABOX_API_KEY` and its siblings in order to serve sessions.

## Technical references

### Source documentation

P6.1 and P7.1 as linked above.

### File map

#### P0 — read first

| File / source | What question it helps verify |
|---------------|-------------------------------|
| [P7.1 D4 and Q44](../../phase-7/PHASE7_P7.1_ECS_DEPLOYMENT_BEHIND_RIFT_TUNNEL.md) | What Phase 7 would inject today |
| [P6.1 D4 and B-33](../../phase-6/PHASE6_P6.1_PREDEFINED_BASE_IMAGE.md) | Which credential publishes an image |

#### Skip

| Path / source | Why it is outside this question |
|---------------|---------------------------------|
| ECS networking and the Cloudflare Tunnel | Unchanged by this phase |

### See also

[`PROVIDER_KEYS_SCOPES_AND_VALIDATION.md`](PROVIDER_KEYS_SCOPES_AND_VALIDATION.md) for the extra InstaBox image scopes; [`VAULT_AND_SEALED_STORAGE.md`](VAULT_AND_SEALED_STORAGE.md) for why the vault key stays in Secrets Manager.
