# Current code state: the model proxy as built, and what a connector gateway can reuse

**Kind:** module
**Source:** `Gafy27/agentbase` on GitHub, branch `main`, HEAD 62848fd (read-only fetch 2026-12-02; earlier notes read 4fedbf1): `src/proxy/proxy.ts`, `src/proxy/main.ts`, `src/worker/turn.ts`, `src/storage/schema.sql`, `src/storage/store.ts`, `src/storage/entities.ts`, `src/cli/main.ts`, `src/agent-spec/schema.ts`.
**Concerns:** the Phase 12 objective: extend the model proxy into a connector gateway.
**Verdict axis:** live
**Status:** draft

**Question:** What did P10.1 build, and which parts can a GitHub and Firecrawl connector reuse?

## Answer in plain language

The model proxy exists as its own process. It finds a caller from a placeholder in a request header, looks up the running message and session behind it, picks the sender's subscription or the org's key, opens the sealed value with the vault key, forwards to one upstream address with the credential swapped, and streams both ways without reading either body. It limits requests in flight per credential, ends a request after a ceiling, and writes one row of numbers per request. Only the Anthropic provider is wired. [S]

The worker mints a placeholder per message and sets the base address and the placeholder in the harness environment, which replaced the old command-line stand-in. The placeholder table holds a hash, the message, the person and the provider, and the rows are read on every request, so a finished turn or a stopped session ends access with no revoke column. The audit log, memberships, sealed org keys and a hidden-prompt helper in the CLI also exist. The agent file's top-level fields are a closed list. [S]

## Why it matters for this project

[P12.1](../PHASE12_P12.1_CONNECTOR_PROXY.md) D1 and D3 extend this process and this table rather than starting a second service, and D13 proposes one new agent field. The proxy has no host routing, no response header rewriting and no minting step, which are the three new parts. [I]

## How it works

One request: the proxy reads the placeholder from the header, loads the caller, finds the profile for the caller's provider, refuses any other path or method, chooses the payer, counts the request against the credential, builds the upstream request with the client's credential headers removed and the real one added, pipes the body up and the answer down, and on close writes the usage row. [S]

## Key findings and evidence

| Claim | Source |
|-------|--------|
| The proxy reads Postgres and the vault key only, and forwards with the credential swapped | `src/proxy/proxy.ts` header comment [S] |
| One profile (Anthropic) with fixed routes and a refusal shape | `src/proxy/proxy.ts` [S] |
| In-flight cap and request ceiling are configuration with defaults | `src/proxy/proxy.ts` [S] |
| The placeholder has a distinct prefix and is stored as a hash | `src/storage/entities.ts`, `src/storage/schema.sql` [S] |
| The caller check joins the running message and session and the active membership | `src/storage/store.ts` [S] |
| The worker sets the base address and placeholder in the harness environment; Codex has no mapping | `src/worker/turn.ts` [S] |
| The CLI has hidden prompts and a command table; two-word commands match first | `src/cli/main.ts` [S] |
| The agent file has a closed list of top-level fields | `src/agent-spec/schema.ts` [S] |

## Limits and unknowns

Read through GitHub only; nothing was run. [G]

## Research recommendation

**Recommendation:** adopt: extend the same process and table with a host router and connector definitions.
**Considered:** a second service (duplicates the placeholder code).
**Why / consequences:** small change; the App key shares the process with the vault key.
**Do not copy:** n/a.

## Technical references

### Source documentation

See the Source line.

### File map

#### P0 — read first

| File / source | What question it helps verify |
|---------------|-------------------------------|
| `src/proxy/proxy.ts` | What the relay does and refuses |
| `src/storage/store.ts` | The caller check and usage row |
| `src/worker/turn.ts` | How a turn sets the harness environment |

#### Skip

| Path / source | Why it is outside this question |
|---------------|---------------------------------|
| `src/sandbox/*` | Provider adapters |

### See also

[P12.1](../PHASE12_P12.1_CONNECTOR_PROXY.md) D1, D3, D13; [P10.1](../../phase-10/PHASE10_P10.1_MODEL_PROXY.md) D3, D8, D10.
