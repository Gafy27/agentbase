# The existing vault and sealed subscription storage

**Kind:** map
**Source:** agentbase repository on GitHub, branch `main`, HEAD 4fedbf1 (2026-12-02 11:46 ART), read-only: `src/credentials/vault.ts`, `src/credentials/credentials.ts`, `src/storage/schema.sql`, `src/storage/store.ts`, `src/api/server.ts`, `src/worker/turn.ts`, `src/cli/main.ts`. Phase documents: [P3.3](../../phase-3/PHASE3_P3.3_CREDENTIALS.md) D1, G2 and D6; [P1.2](../../phase-1/PHASE1_P1.2_STORAGE_AND_KEYS.md) L1 and G2.
**Concerns:** whether provider keys can use the same seal-and-store path that subscription tokens already use (P8.1 D1, D10).
**Verdict axis:** live
**Status:** draft

**Question:** How does the existing vault store subscription tokens in Postgres, and what does that imply for storing sandbox provider keys the same way?

## Answer in plain language

The service already keeps Claude subscription tokens in Postgres as sealed bytes, not as plaintext. The vault function uses AES-256-GCM. The key is `AGENTBASE_SECRET_KEY`, 32 random bytes written as base64. The stored layout is a fresh nonce, then the authentication tag, then the ciphertext. Opening a row with the wrong key, or after a byte was changed, throws; it does not return garbage. The API seals the token before it calls the store, and the store never sees the plaintext. The worker opens the sealed bytes only when a turn needs that subscription, and it holds the value in memory for that turn. List and connect responses do not include the token. The CLI also avoids writing the token to disk: `login claude` sends it once and prints only the expected expiry. [S]

P3.3 D1 and G2, and the phase plan's shared scope, said secret values never touch Postgres, and the owner had rejected an encrypted column (t472u). The schema comments record a later owner amendment: subscription tokens are kept here, encrypted. P1.2 G2 still holds for a stolen database copy, as long as the vault key is not in that copy. [S]

## Why it matters for this project

The owner asked to store sandbox provider keys the same way (t507u). The vault, the "store never sees plaintext" split, the scrubber, and the "never return the value" rule already exist and can be reused. The cost is that the vault key now opens two kinds of secret, and v1 still has no rotation for it. [I]

## How it works

A signed-in user runs `login claude`. The CLI obtains a token and posts it to the subscriptions route. The API seals the token with the vault key and upserts one row per user and provider. Later, a worker that claims a turn loads the sealed row for that user and provider, opens it, and uses it for the run. Before an event is stored, the scrubber replaces any exact occurrence of known secret values. [S]

## Key findings and evidence

| Claim | Source |
|-------|--------|
| AES-256-GCM; `AGENTBASE_SECRET_KEY` is 32 bytes, base64; stored layout is nonce, then tag, then ciphertext; a wrong key or a changed byte throws | `src/credentials/vault.ts` and its tests [S] |
| The file comment states an owner decision: subscription tokens are kept in Postgres, encrypted, not in a secret store, and that this amends P3.3 D1 and G2 | `src/credentials/vault.ts` header [S] |
| The `subscriptions` table holds `user_id`, `provider`, `sealed` bytes, and `expires_at`; one row per user and provider; the schema comment records the same amendment | `src/storage/schema.sql` [S] |
| `connectSubscription` and `subscriptionFor` take or return sealed buffers; the store file never sees a clear token | `src/storage/store.ts` [S] |
| The API seals in the route handler; the worker opens in the turn; both already read `AGENTBASE_SECRET_KEY` | `src/api/server.ts`; `src/worker/turn.ts`; `src/api/main.ts`; `src/worker/worker.ts` [S] |
| The scrubber replaces exact occurrences of known values in stored event data | `src/credentials/credentials.ts` [S] |
| The subscription connect response type is documented as never returning the token | `src/cli/api.ts`; `src/cli/main.ts` [S] |
| P3.3 D1 still says values live only in a secret manager; P3.3 pass 1 rejected an encrypted Postgres column because the owner said never in Postgres (t472u) | [P3.3](../../phase-3/PHASE3_P3.3_CREDENTIALS.md) [S] |

## Limits and unknowns

The code was read, not run. Vault-key rotation is not implemented, and P7.1 D4 says the vault key never changes after first use in v1. Whether a provider error string contains a key was not tested (P8.1 B-52). No provider-connection table exists yet. [G]

## Research recommendation

**Recommendation:** adapt the subscription path for org-scoped provider keys: same vault, same "seal before the store" split, same "never return the value" rule, and the same scrubber.
**Considered:** putting provider keys in Secrets Manager (P3.3 D1, P7.1 D4); keeping them only as worker environment variables (the code today).
**Why / consequences:** one encryption path, no provider keys in the task definition. Cost: the vault key becomes a single point of failure for two secret kinds.
**Do not copy:** subscription ownership, which is per user; provider keys are per organization.

## Technical references

### Source documentation

P3.3 and P1.2 as linked above; the schema comment in `src/storage/schema.sql`.

### File map

#### P0 — read first

| File / source | What question it helps verify |
|---------------|-------------------------------|
| `src/credentials/vault.ts` | How a value is sealed and opened |
| `src/storage/schema.sql` | What the subscriptions table stores |

#### P1 — implementation detail

| File / source | When to open it |
|---------------|-----------------|
| `src/storage/store.ts` | The store never sees plaintext |
| `src/credentials/credentials.ts` | The scrubber |
| `src/api/server.ts` | The connect route |

#### Skip

| Path / source | Why it is outside this question |
|---------------|---------------------------------|
| Harness parsers | No effect on storage |

### See also

[`SDK_PER_CALL_KEYS.md`](SDK_PER_CALL_KEYS.md) for how a worker would use an opened provider key.
