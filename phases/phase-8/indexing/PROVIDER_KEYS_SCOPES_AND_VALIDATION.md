# Provider API keys, scopes and a cheap validation call

**Kind:** module
**Source:** vendor documentation read 2026-12-02: [InstaBox TypeScript SDK](https://instabox.sh/docs/reference/sdk), [InstaBox API keys](https://instabox.sh/docs/security/api-keys), [InstaBox API overview](https://instabox.sh/docs/api-reference/introduction), [InstaBox snapshots](https://instabox.sh/docs/machines/snapshots), [E2B API key](https://docs.e2b.dev/api-key), [E2B list sandboxes](https://docs.e2b.dev/sandbox/list), [Daytona authentication](https://www.daytona.io/docs/en/authentication/), [Daytona sandboxes](https://www.daytona.io/docs/en/sandboxes/).
**Concerns:** the scopes and the validation call in P8.1 D4 and D8; B-53, B-54, B-56, B-58.
**Verdict axis:** live
**Status:** draft

**Question:** What access does an InstaBox, E2B or Daytona API key need for agentbase to run sandboxes, and which cheap read-only call can check a key when it is added?

## Answer in plain language

InstaBox documents API key scopes in detail. A key that creates, connects, pauses, resumes and runs commands needs `machines:write`. A key that deletes a machine needs `machines:delete`. A key that starts a machine from a private snapshot name, or that lists snapshots, needs `images:read`. Write and delete include read. Creating a snapshot needs `images:write`, and deleting one needs `images:delete`. The TypeScript SDK lists the same scopes for each call. A personal key created with no explicit scopes already has the three running-sandbox scopes. A call outside the key's scopes returns 403 `missing_scope`. [S]

A cheap check that does not create a machine is a list call. For InstaBox, listing machines exercises `machines:read`, and listing snapshots exercises `images:read`. Together they confirm the two read scopes a running-sandbox key needs. They cannot prove write or delete. InstaBox documents the key form (`ibk_`) and several 401 codes for a bad, expired or revoked key. Listing keys in the InstaBox CLI needs a person sign-in, not the API key itself, so the service cannot ask the key "what scopes do you have?". [S]

E2B authenticates the SDK and CLI with one API key, set as an environment variable or passed into a call. Listing sandboxes is a documented read-only call and can be limited to the first page. Daytona authenticates with an API key that is scoped to one organization and a set of dashboard permissions, sent as a bearer token. Listing sandboxes is again the cheap call. E2B and Daytona key format, expiry and exact permission names were not fully inventoried (B-56, B-58). [S]

## Why it matters for this project

The owner asked for an optional check when a key is added, and stated the InstaBox running-sandbox scopes. The list calls above are the cheapest documented checks that do not create a machine. Image publish in Phase 6 needs extra InstaBox scopes, so a running-sandbox connection and a publish connection are not the same thing. [I]

## How it works

The API receives a key, optionally checks its shape, and calls list with the key as an SDK option. If InstaBox returns `missing_scope` on the snapshot list, the add fails and the message names `images:read`. If the key is invalid, the add fails with the provider's error code and without the key. If both lists succeed, the key is sealed. The first real create or destroy is still the proof of write and delete rights. [I]

## Key findings and evidence

| Claim | Source |
|-------|--------|
| InstaBox running-sandbox scopes: `machines:write`, `machines:delete`, `images:read`; snapshot create and delete need `images:write` and `images:delete`; write and delete include read; creating from a snapshot name also needs `images:read` | [TypeScript SDK](https://instabox.sh/docs/reference/sdk); [API keys](https://instabox.sh/docs/security/api-keys) [S] |
| A default personal InstaBox key already has those three running-sandbox scopes; a workspace key defaults to `workspace:admin` | [API keys](https://instabox.sh/docs/security/api-keys) [S] |
| `Sandbox.list` needs `machines:read`; `listSnapshots` needs `images:read`; 403 `missing_scope` names the required scopes | [TypeScript SDK](https://instabox.sh/docs/reference/sdk) [S] |
| InstaBox keys use the `ibk_` form; 401 codes include `malformed_key`, `invalid_key`, `expired_key` and `revoked_key` | [API overview](https://instabox.sh/docs/api-reference/introduction) [S] |
| An InstaBox key belongs to exactly one workspace and can manage that workspace's machines; other workspaces are 404 | [API keys](https://instabox.sh/docs/security/api-keys) [S] |
| A key with `machines:write` can select InstaBox Org Secrets for a new machine | [API keys](https://instabox.sh/docs/security/api-keys) [S] |
| E2B: set `E2B_API_KEY` or pass the key into the call; `Sandbox.list` lists running and paused sandboxes and is paginated | [API key](https://docs.e2b.dev/api-key); [list sandboxes](https://docs.e2b.dev/sandbox/list) [S] |
| Daytona: an API key identifies one organization and carries dashboard permissions; the SDK takes it in config or from `DAYTONA_API_KEY`; list is a documented call | [authentication](https://www.daytona.io/docs/en/authentication/); [sandboxes](https://www.daytona.io/docs/en/sandboxes/) [S] |

## Limits and unknowns

Documentation only; no key was sent to a provider. Write and delete rights cannot be confirmed by a list call (B-53). E2B and Daytona permission models and key rotation across a replacement key in the same account are unverified (B-54, B-56, B-58). No InstaBox "scopes of this key" route that accepts the key itself was found. [G]

## Research recommendation

**Recommendation:** adapt: validate with first-page list calls, require the three InstaBox running-sandbox scopes, and treat first create and first destroy as the proof of write and delete.
**Considered:** storing the key with no call; creating and immediately destroying a throwaway machine (proves write and delete, costs time and quota, and is not cheap).
**Why / consequences:** typos and missing `images:read` are caught at add time, without starting a machine.
**Do not copy:** InstaBox `workspace:admin` as a required scope for a running-sandbox key; it is more than the worker needs.

## Technical references

### Source documentation

See the Source line.

### File map

#### P0 — read first

| File / source | What question it helps verify |
|---------------|-------------------------------|
| [InstaBox TypeScript SDK, Scopes](https://instabox.sh/docs/reference/sdk) | Which scope each call needs |
| [InstaBox API keys](https://instabox.sh/docs/security/api-keys) | Workspace scope and Org Secrets warning |

#### Skip

| Path / source | Why it is outside this question |
|---------------|---------------------------------|
| InstaBox desktop and file APIs | Not used to validate a key |

### See also

[`SDK_PER_CALL_KEYS.md`](SDK_PER_CALL_KEYS.md) for passing the key into those list calls; [`PHASE6_AND_PHASE7_FIT.md`](PHASE6_AND_PHASE7_FIT.md) for the extra image-write scopes.
