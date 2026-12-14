# What the agentbase code does today about users, orgs, keys and credentials

**Kind:** map
**Source:** GitHub `Gafy27/agentbase`, branch `main`, HEAD 4fedbf1 (2026-12-02 11:46 ART), read-only through `git show` after a fetch: `src/storage/schema.sql`, `src/storage/store.ts`, `src/storage/entities.ts`, `src/storage/bootstrap.ts`, `src/auth/auth.ts`, `src/api/server.ts`, `src/worker/queue.ts`, `src/worker/turn.ts`, `src/cli/main.ts`.
**Concerns:** whether the owner's description of the current state is right (P9.1 context, D1, D3, D4, D5; B-62, B-63, B-65).
**Verdict axis:** live
**Status:** draft

**Question:** Does the code match the owner's statement that orgs own keys, agents and sessions, that one user belongs to one org with no role, that subscriptions belong to the user, that org keys have no user, and that keys have no scopes or expiry?

## Answer in plain language

Yes, every point is confirmed, with two small corrections and four findings the design needs. An org owns its API keys, agents and sessions, and queries filter by org. The person row has a required, unique org id and no role column, and signup creates the person and a new org in one statement. A Claude subscription token is stored sealed, one row per person and provider. An org API key resolves to an org with no person. A key row has a hash, a prefix, a created time and a revoked time, and nothing else. [S]

The two corrections. First, the session that an org key creates does carry an empty person, and the worker then fails the turn with the message "no subscription: run agentbase login claude", which tells a key user to do something they cannot do. Second, the worker picks the subscription by the session's creator, not by the sender of the message, because the message row has no person. [S]

## Why it matters for this project

The design has to change the principal that every request uses, so the first slice touches all routes. The sender rule needs a person on each message. The shared sandbox rules cannot be enforced in code yet, because the sandbox record does not exist. [I]

## How it works

A request carries a bearer value. The service hashes it and looks in the key table, then in the token table joined to the person. A key gives an org and no person. A CLI token gives the person's org and the person. Routes receive the org and the person (empty for a key). Creating a session stores that person on the session. When a worker claims a message, it takes the session's person, reads that person's sealed subscription for the harness's provider, opens it with the vault key, and puts it in the harness command line for that run. [S]

## Key findings and evidence

| Claim | Source |
|-------|--------|
| The person row has `org_id` required and unique, `email` unique, a password hash, and no role | `src/storage/schema.sql` [S] |
| Org names are unique, and signup names the org after the email | `src/storage/schema.sql`; `src/auth/auth.ts` signup [S] |
| Signup creates the org and its one person in a single statement | `src/auth/auth.ts` [S] |
| A key row holds org, prefix, hash, created and revoked times only; no person, scope, expiry or last-used time | `src/storage/schema.sql` [S] |
| Keys are created only by the operator bootstrap command; no route or CLI command creates or lists keys | `src/storage/bootstrap.ts`; `src/api/server.ts`; `src/cli/main.ts` [S] |
| The resolver returns org and no person for a key, and org and person for a CLI token | `src/storage/store.ts` `principal` [S] |
| A session has an optional person; the create route passes the caller's person, empty for a key | `src/storage/entities.ts`; `src/storage/store.ts`; `src/api/server.ts` [S] |
| A message has an author of "user" or "agent" and no person | `src/storage/schema.sql` [S] |
| The worker reads the subscription of the claimed session's person and fails the turn without one | `src/worker/queue.ts`; `src/worker/turn.ts` [S] |
| Subscriptions are one row per person and provider, sealed with the vault, expiry set to a year from connection | `src/storage/schema.sql`; `src/api/server.ts` [S] |
| The token goes into the harness command line, marked in the code as a stand-in until the model proxy exists | `src/worker/turn.ts` [S] |
| There is no sandbox table; machines belong to a session | `src/storage/schema.sql`; `src/cli/main.ts` comment [S] |

## Limits and unknowns

Source was read, not run. No production data exists to check how many sessions or keys have no person (B-65). Later commits on `main` after 4fedbf1 were not present when fetched. [G]

## Research recommendation

**Recommendation:** adapt the existing principal, store and turn code; do not rebuild them. Add the membership table beside the person and move the org lookup there in steps.
**Considered:** a new auth layer (rejected: the hashing, tokens and throttle already work).
**Why / consequences:** a smaller, reversible change. Cost: every query that read the person's org must change.
**Do not copy:** the empty person for keys, and the failure message that tells a key user to run a person-only command.

## Technical references

### Source documentation

P1.2, P1.4, P2.1, P3.3 and P5.1 in this space.

### File map

#### P0 — read first

| File / source | What question it helps verify |
|---------------|-------------------------------|
| `src/storage/schema.sql` | The shape of orgs, people, keys, sessions, messages, subscriptions |
| `src/storage/store.ts` | How a bearer value becomes org and person |
| `src/worker/turn.ts` | Which credential a turn uses |

#### P1 — implementation detail

| File / source | When to open it |
|---------------|-----------------|
| `src/auth/auth.ts` | Signup, login, tokens, throttle |
| `src/api/server.ts` | The routes and their context |

#### Skip

| Path / source | Why it is outside this question |
|---------------|---------------------------------|
| Harness parsers and sandbox drivers | No effect on identity |

### See also

[`CLAUDE_SUBSCRIPTION_TERMS_RISK.md`](CLAUDE_SUBSCRIPTION_TERMS_RISK.md) for why the token's reach matters.
