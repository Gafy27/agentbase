# Provider SDKs can take a key per call, so one worker can serve many organizations

**Kind:** module
**Source:** vendor documentation read 2026-12-02: [InstaBox TypeScript SDK](https://instabox.sh/docs/reference/sdk), [E2B API key](https://docs.e2b.dev/api-key), [E2B SDK client](https://docs.e2b.dev/client), [Daytona authentication](https://www.daytona.io/docs/en/authentication/), [Daytona TypeScript client](https://www.daytona.io/docs/en/typescript-sdk/daytona/). Agentbase code on GitHub main, HEAD 4fedbf1, read-only: `src/sandbox/index.ts`, `src/sandbox/instabox.ts`, `src/sandbox/e2b.ts`, `src/sandbox/daytona.ts`.
**Concerns:** P8.1 D5 and L3; the risk of setting process environment variables in a multi-org worker.
**Verdict axis:** live
**Status:** draft

**Question:** Can the InstaBox, E2B and Daytona SDKs take an API key as a constructor or call option, so a single worker process can use a different key per organization without setting its environment?

## Answer in plain language

Yes, all three official SDKs document a way to pass the key in code, and that value wins over the environment. InstaBox says every static call (`create`, `connect`, `list`, `kill`, and the snapshot, metrics and usage calls) also takes the key and URL as options, which win over the environment. A `Sandbox` object then keeps its connection, so its own methods take no key. E2B says you can set `E2B_API_KEY` or pass the key into `Sandbox.create`, and it also documents an `E2B` client constructed with the key when one process needs several keys or teams. Per-call options win over the client, which wins over the environment. Daytona documents a constructor that takes `apiKey`, and that configuration in code wins over environment variables and dotenv files. With no key from either place, each SDK errors before or on the first request. [S]

The agentbase adapters do not use those options today. They construct drivers that rely on the process environment, and `sandboxAdapters` only enables a provider whose environment variable is set. The Daytona driver even notes that the SDK throws at construction without `DAYTONA_API_KEY`, and it builds the client on first use, still without passing a key. [S]

## Why it matters for this project

A worker that serves more than one organization cannot assign `INSTABOX_API_KEY` (or the E2B or Daytona equivalent) on the process: the next turn might belong to a different org. The documented per-call and constructor options are what make P8.1 D5 possible. The current adapters have to change to take a key; that is a code gap, not a vendor gap. [I]

## How it works

The worker opens the organization's sealed key, passes it into the SDK option or constructor for that one create, resume, pause, exec or destroy, and drops the value when the call returns. It never assigns the process environment. Two turns on the same worker, for two organizations, use two different client options and do not share a key. [I]

## Key findings and evidence

| Claim | Source |
|-------|--------|
| InstaBox static calls take `apiKey` and `apiUrl` as options that win over the environment; with neither, `InstaboxAuthError` `missing_api_key` is thrown before any request; the key is sent as `X-API-Key` | [TypeScript SDK](https://instabox.sh/docs/reference/sdk) [S] |
| E2B accepts `E2B_API_KEY` or a key passed to `Sandbox.create`; an `E2B` client with `apiKey` is the documented way to use several keys in one process; per-call options win over the client, which wins over the environment | [API key](https://docs.e2b.dev/api-key); [SDK client](https://docs.e2b.dev/client) [S] |
| Daytona resolves config in this order: code, process environment, dotenv files (with an exception for the API URL), then defaults; `new Daytona({ apiKey })` is documented; with no key and no JWT the constructor or first v0 access raises an authentication error | [authentication](https://www.daytona.io/docs/en/authentication/); [TypeScript client](https://www.daytona.io/docs/en/typescript-sdk/daytona/) [S] |
| agentbase enables an adapter only when the provider's environment variable is set, and the three drivers do not pass a key option | `src/sandbox/index.ts`, `instabox.ts`, `e2b.ts`, `daytona.ts`, HEAD 4fedbf1 [S] |

## Limits and unknowns

Documentation and a source read; the adapters were not run with a per-call key. Whether every method the adapters use honors the option (in particular E2B `Sandbox.list`, `pause` and `kill` on the top-level export versus the `E2B` client) should be checked against the pinned SDK versions when the adapters are changed. Daytona's constructor reading leftover process environment if code omits a field is a reason to pass the key explicitly and to keep the environment unset in a multi-org deploy. [G]

## Research recommendation

**Recommendation:** adapt the adapters to take a key on each call, using InstaBox call options, an E2B client per organization or per call, and a Daytona client constructed with `apiKey`.
**Considered:** setting and unsetting the process environment around each call (racy in a concurrent worker); one worker process per organization (heavy and unnecessary once the SDKs accept a key).
**Why / consequences:** one worker can serve many organizations safely. Cost: the drivers change, and Daytona's current "construct on first use from the environment" path goes away.
**Do not copy:** the current `sandboxAdapters` filter that treats a missing process environment variable as "this provider is disabled for the whole process".

## Technical references

### Source documentation

See the Source line.

### File map

#### P0 — read first

| File / source | What question it helps verify |
|---------------|-------------------------------|
| [InstaBox TypeScript SDK, Install and authenticate](https://instabox.sh/docs/reference/sdk) | Per-call `apiKey` |
| [E2B SDK client](https://docs.e2b.dev/client) | Several keys in one process |
| `src/sandbox/index.ts` | How the code enables adapters today |

#### Skip

| Path / source | Why it is outside this question |
|---------------|---------------------------------|
| Command and file APIs inside an already connected sandbox | They use the connection already made |

### See also

[`VAULT_AND_SEALED_STORAGE.md`](VAULT_AND_SEALED_STORAGE.md) for where the key is opened; [`PROVIDER_KEYS_SCOPES_AND_VALIDATION.md`](PROVIDER_KEYS_SCOPES_AND_VALIDATION.md) for the list calls used at add time.
