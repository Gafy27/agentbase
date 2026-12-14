# Current code state: the token stand-in and the missing Codex mapping

**Kind:** module
**Source:** `Gafy27/agentbase` on GitHub, branch `main`, HEAD 4fedbf1 (fresh read-only fetch 2026-12-02 found no newer commit): `src/worker/turn.ts`, `src/harness/claude-code.ts`, `src/harness/codex.ts`, `src/sandbox/adapter.ts`, `src/credentials/vault.ts`.
**Concerns:** the Phase 10 objective: what the proxy replaces.
**Verdict axis:** live
**Status:** draft

**Question:** How does a model credential reach a harness today, and what would the proxy change in the code?

## Answer in plain language

The worker maps the Claude harness to the provider and the variable `CLAUDE_CODE_OAUTH_TOKEN`, opens the creator's sealed token with the vault, and puts `variable=token` in front of the harness command line. The adapter starts the command with `setsid sh -c` inside the sandbox and logs to a file, so the token is visible in the process list of that machine. A comment in the code calls this a stand-in for the model proxy (P3.3 D3). Codex has no mapping, so its turns fail with a stated reason. The Claude command builds everything else on the command line (model, permissions, instructions, tool servers); the Codex command passes tool servers with `-c` overrides and writes only an instructions file, so no credential file exists today. [S]

## Why it matters for this project

The stand-in is P9.1 B-62 and the reason a shared sandbox cannot take a personal login. The proxy replaces the injected token with a placeholder and a base address in the same place, so the change is small and local to the worker's turn start and the harness environment. [I]

## How it works

At turn start the worker would pick the credential, write the placeholder record, and set the base address and placeholder where it now sets the real token; for Codex it would add a provider override to the existing `-c` list and the key variable. The vault's open call leaves the worker for subscription tokens. [I]

## Key findings and evidence

| Claim | Source |
|-------|--------|
| Claude maps to `CLAUDE_CODE_OAUTH_TOKEN`; Codex maps to nothing | `src/worker/turn.ts` [S] |
| The token is opened and placed in the run's command line, labelled STAND-IN | `src/worker/turn.ts` [S] |
| The harness starts with `setsid sh -c` and a log file | `src/sandbox/adapter.ts` [S] |
| Codex uses `-c` overrides and a private home with an instructions file | `src/harness/codex.ts` [S] |
| Claude puts model, permissions, instructions and tools on the command line | `src/harness/claude-code.ts` [S] |
| The vault is AES-256-GCM with the service's secret key | `src/credentials/vault.ts` [S] |

## Limits and unknowns

Read through GitHub at HEAD 4fedbf1 only; nothing was run. Org model API keys do not exist yet (P9.1 D3). [G]

## Research recommendation

**Recommendation:** adopt: replace the stand-in in place and delete it, with no flag.
**Considered:** keep it behind a flag (rejected: a flag keeps a token on a command line).
**Why / consequences:** the worker stops opening subscription tokens.
**Do not copy:** n/a.

## Technical references

### Source documentation

See the Source line.

### File map

#### P0 — read first

| File / source | What question it helps verify |
|---------------|-------------------------------|
| `src/worker/turn.ts` | Where the token is opened and placed |
| `src/harness/codex.ts` | Where a provider override would go |

#### Skip

| Path / source | Why it is outside this question |
|---------------|---------------------------------|
| `src/harness/parser.ts` | Output parsing only |

### See also

[P10.1](../PHASE10_P10.1_MODEL_PROXY.md) D12; [P9.1](../../phase-9/PHASE9_P9.1_MEMBERSHIPS_USERS_ORGS_ACCOUNTS.md) B-62.
