# P8.1 Sandbox provider connections: the org adds an API key, the worker loads it

Status: draft (architecture pass 1, 2026-12-02). Not reviewed. No D is BINDING. Gates Q46–Q51 open. Blockers B-52–B-58 open.
Extends: [P3.3](../phase-3/PHASE3_P3.3_CREDENTIALS.md) D1, G2 and D6 (where credentials live and how they are scrubbed), and P3.3's non-goal of an API for org secret values, narrowed here to sandbox provider keys only; [P1.2](../phase-1/PHASE1_P1.2_STORAGE_AND_KEYS.md) L1 and G2 (plain secret values in Postgres); [P1.1](../phase-1/PHASE1_P1.1_AGENT_SPEC.md) D7 (the YAML `provider` field); [P4.1](../phase-4/PHASE4_P4.1_CLI.md) (the CLI command set); [P6.1](../phase-6/PHASE6_P6.1_PREDEFINED_BASE_IMAGE.md) D4 and B-33 (which credential publishes an image); [P7.1](../phase-7/PHASE7_P7.1_ECS_DEPLOYMENT_BEHIND_RIFT_TUNNEL.md) D4 and Q44 (provider keys in Secrets Manager). It edits none of them.
Depends on: [P1.4](../phase-1/PHASE1_P1.4_USERS_AND_AUTH.md) for who is signed in, [P3.1](../phase-3/PHASE3_P3.1_SANDBOX_ADAPTERS.md) for the adapters, [P5.1](../phase-5/PHASE5_P5.1_SHARED_SANDBOXES.md) for org-scoped sandboxes.
Research: [the vault and sealed storage](indexing/VAULT_AND_SEALED_STORAGE.md), [provider keys, scopes and validation](indexing/PROVIDER_KEYS_SCOPES_AND_VALIDATION.md), [SDK per-call keys](indexing/SDK_PER_CALL_KEYS.md), [Phase 6 and Phase 7 fit](indexing/PHASE6_AND_PHASE7_FIT.md).

## Design explained

Today the worker starts a sandbox only if the process has an environment variable such as `INSTABOX_API_KEY`. That forces the operator to put a provider key on the worker, and it cannot give each organization its own key. The owner wants to add a provider by putting an API key into the service, so the running worker does not need that environment variable (t507u). [pass 1]

A signed-in user, or an organization API key, adds a sandbox provider connection for InstaBox, E2B or Daytona. The CLI command `provider add` asks for the key on a hidden prompt. It never accepts the key as an argument or a flag. The CLI sends the key to the API once. The API may check the key with a cheap read-only call to the provider, then seals it with the same AES-256-GCM vault that already stores subscription tokens, and writes only the ciphertext to Postgres under the organization. The key is never returned, logged, or shown again. `provider list` prints the provider, the connection name and the dates. `provider remove` deletes the connection. [pass 1]

When a worker creates or resumes a sandbox, it loads that organization's sealed key, opens it with `AGENTBASE_SECRET_KEY`, and passes the value to the provider SDK as a call option. It does not set the process environment, so two organizations on one worker cannot see each other's keys. The agent's YAML field `provider` selects the connection. If the organization has more than one key for the same provider, an optional connection name in the YAML picks one. [pass 1]

This follows the subscription-token path already in the code, which itself amended P3.3 D1: plaintext never touches Postgres; ciphertext does. The cost is that the vault key now also protects provider keys, and a leaked vault key plus a database copy would open them. Secrets Manager no longer holds provider keys, which answers P7.1 Q44 as a proposal without editing it. [pass 1]

## Context and scope

The agentbase code on GitHub main (HEAD 4fedbf1, 2026-12-02 11:46 ART) enables a sandbox adapter only when `E2B_API_KEY`, `DAYTONA_API_KEY` or `INSTABOX_API_KEY` is in the process environment. P7.1 D4 would put those keys in Secrets Manager on the worker task. P3.3 D1 said credential values live only in a secret manager and never in Postgres; the owner had rejected an encrypted Postgres column (t472u). The same repository later stored subscription tokens as sealed bytes in Postgres, using the vault in `src/credentials/vault.ts` and `AGENTBASE_SECRET_KEY`, after an owner amendment recorded in the schema. This phase applies that path to sandbox provider keys, at the owner's request (t507u). [pass 1]

In scope: the connection record, the CLI and API, how the worker loads a key, validation, rotation and removal, YAML selection, InstaBox scopes, and the effect on Phase 6 and Phase 7. Out of scope: model API keys and subscription logins (P3.3), the adapter's sandbox lifecycle (P3.1), and any code. [pass 1]

## Goals and non-goals

**Goals**

- **G1 —** A person adds, lists and removes the organization's InstaBox, E2B or Daytona key without an environment variable on the worker. [pass 1]
- **G2 —** The plaintext key is never stored, logged, returned, or shown after it is entered. [pass 1]
- **G3 —** The worker uses the organization's key when it creates or resumes a sandbox. [pass 1]
- **G4 —** Replacing or removing a key has a defined effect on running sandboxes. [pass 1]

**Non-goals**

- A marketplace of providers, or sharing a key across organizations.
- Storing model API keys or GitHub tokens this way; P3.3 still owns those.
- A web page for pasting keys; the CLI and the API are enough in v1.

## Responsibilities and dependencies

| Part | Owns and hides | Caller-visible behavior | Depends on, and why |
|------|----------------|-------------------------|---------------------|
| CLI `provider` commands | The hidden prompt and the request body | add, list and remove succeed or say why; the key never appears in the terminal after entry | The API |
| API provider routes | Validation, sealing, metadata responses | A connection is added, listed or removed; responses have no key | The vault; Postgres; optional provider list calls |
| Connection store | Ciphertext, names, dates, which machines used a connection | Get sealed bytes by org, provider and name | P1.2 Postgres |
| Worker | Opening the key and passing it to the adapter for one call | A sandbox is created or resumed with that org's key, or the turn fails with a message to add a provider | The vault; P3.1 adapters |
| Event and error scrubber | Exact occurrences of the key | Values replaced before events or errors are stored or returned | P3.3 D6 |

## Decisions and rationale

### D1 — Provider keys are sealed in Postgres under the organization, with the same vault as subscription tokens

Each connection belongs to one organization and names one provider (`instabox`, `e2b` or `daytona`) and one connection name, which is `default` when the user omits a name. The API seals the key with AES-256-GCM and `AGENTBASE_SECRET_KEY`, the same function that seals subscription tokens (`src/credentials/vault.ts`). Postgres stores only the ciphertext, the names, who added it, and the dates. The store layer never sees the plaintext, as with subscriptions. The vault key stays in the process environment, and in deployment in Secrets Manager, not in Postgres. A stolen database copy without the vault key cannot open the keys, which keeps the intent of P1.2 G2. This amends P3.3 D1 and G2 and P1.2 L1 for this class of secrets, at the owner's request, and matches the subscription path already in the code. [pass 1]

### D2 — The CLI and the API add, list and remove a connection; the key is entered hidden and never shown again

The CLI gains three commands, described here in prose: `provider add`, `provider list` and `provider remove`. `provider add` takes the provider and an optional connection name. It prints a prompt, reads the key from the terminal with echo turned off, and requires a real terminal, so a shell history line or a process list cannot capture the key. It refuses a key given as a flag, a positional argument, or a value already on the command line. It does not write the key to the CLI config or to any local file. It sends the key once in the request body of the add route and forgets it. Automation that cannot use a terminal calls the API directly with an organization API key and must not log the body. [pass 1]

The API offers three routes under a path such as `/providers`: add, list and remove. Add accepts the provider, an optional name, and the key. It returns the provider, the name and the timestamps, never the key. List returns the same metadata for the organization, with no key and no key suffix. Remove takes the provider and the name. There is no route that returns a key. [pass 1]

### D3 — The signed-in user and the organization's API keys can manage connections

A connection is an organization resource, not a personal plan, so both a signed-in user (a CLI token) and an organization API key may add, list and remove it. Subscriptions stay limited to a person (P3.3 D2). Whether to restrict management to the signed-in user is Q49. In v1 there is one user per organization (P1.4). [pass 1]

### D4 — Adding a key may validate it with a cheap read-only call

The proposed default (Q47) is to validate before sealing. The API makes a cheap list call with the key passed as an SDK option, not as a process environment value. For InstaBox it lists machines (`machines:read`, included in `machines:write`) and lists snapshots (`images:read`). For E2B and Daytona it lists sandboxes and stops after the first page. A refused or malformed key fails the add with a message that names the provider error and never repeats the key. A missing InstaBox `images:read` scope fails the add and tells the user which scopes a running-sandbox key needs: `machines:write`, `machines:delete` and `images:read` ([InstaBox TypeScript SDK](https://instabox.sh/docs/reference/sdk)). A read-only call cannot prove write or delete rights; the first create or destroy does that (B-53). InstaBox keys have a documented `ibk_` form; a shape check can reject an obvious typo before any network call. E2B and Daytona key shapes are not documented here (B-56). [pass 1]

### D5 — The worker loads the organization's key for each create or resume and passes it to the SDK; environment variables are only an optional fallback

At create and at resume, and at any later pause, destroy or exec for that machine, the worker loads the sealed row for the organization, the YAML provider, and the connection name. It opens the key, calls the adapter with that value as an SDK option, and discards it when the call finishes. InstaBox documents that every static call takes `apiKey` in its options and that the option wins over the environment ([TypeScript SDK](https://instabox.sh/docs/reference/sdk)). E2B documents a client constructed with the key, and per-call options that win over the environment, which is the supported way to use several keys in one process ([SDK client](https://docs.e2b.dev/client)). Daytona documents a constructor that takes `apiKey` ([authentication](https://www.daytona.io/docs/en/authentication/)). The worker must not assign the key to `E2B_API_KEY`, `DAYTONA_API_KEY` or `INSTABOX_API_KEY` on the process, because one worker serves many organizations. [pass 1]

The current code enables adapters at process start from those environment variables (`src/sandbox/index.ts`). That rule is replaced by a lookup per organization. If the organization has no connection, the turn fails before a sandbox is created, with a message to run `provider add`. Environment variables remain only as an optional operator fallback when the organization has no stored connection (Q46). A deployment that serves more than one organization must not set those variables, because a fallback key would be used for every organization that has not added its own. [pass 1]

### D6 — Replacing a key overwrites the ciphertext; removal is refused while machines still use the connection

`provider add` with the same provider and the same name replaces the sealed value and updates the date, after the same validation as a first add. Running sandboxes stay as they are. A new key that belongs to the same InstaBox workspace can still list, resume and delete those machines, because an InstaBox key is scoped to a workspace, not to a machine ([API keys](https://instabox.sh/docs/security/api-keys)). The same account-level rule is assumed for E2B and Daytona and is unverified (B-54). A key from a different account cannot manage the old machines; resume and destroy then fail with a clear error, and the operator must add a key for the original account or destroy the machines from that provider's own console. [pass 1]

Each machine row records which connection created it (an extension of the machine record in P1.2, written here and not edited there). `provider remove` is refused while any machine in a state other than destroyed still names that connection (Q48). The user deletes those sandboxes first, which still needs the key, and then removes the connection. A force-remove that leaves provider machines running is rejected in v1, because it would leave unpaid instances the service can no longer stop. Removing a connection does not itself destroy machines. [pass 1]

### D7 — The YAML `provider` field selects the connection; an optional name distinguishes several keys for one provider

The existing `sandbox.provider` field (P1.1 D7) selects the provider and, when the organization has exactly one connection for it, that connection. An optional `connection` field on the sandbox block names a connection when the organization has more than one key for the same provider. If the field is omitted and several connections exist, the start fails with a message to set `connection`. The default name is `default`, which is what `provider add` uses when the user omits a name. This extends P1.1 without editing it. The exact field name and the default rule are Q50. [pass 1]

### D8 — InstaBox running-sandbox keys need `machines:write`, `machines:delete` and `images:read`; image publish needs more

An InstaBox key that only creates, resumes, pauses and deletes sandboxes from an existing snapshot needs `machines:write`, `machines:delete` and `images:read`, as the SDK documents and as the owner stated. `images:read` is required to resolve a private snapshot name. Creating a snapshot, including a worker bake (P7.1 Q43, the code path in `src/sandbox/instabox-bake.ts`) or an operator import (P6.1 D4), also needs `images:write`. Deleting an old tag (P6.1 D7) needs `images:delete`. The add command does not require those image-write scopes for a running-sandbox connection. A connection used to publish images should be a named connection that includes them, or an operator key used only on the operator's machine (Q51, which also proposes an answer to P6.1 B-33). [pass 1]

### D9 — Phase 7 no longer puts provider keys in Secrets Manager; the API already holds the vault key

P7.1 D4 would store the three provider keys in Secrets Manager and give them only to the worker (Q44). This phase proposes that those entries go away. The worker loads keys from Postgres. Both the API and the worker already need `AGENTBASE_SECRET_KEY`: the API to seal a new key, the worker to open one, and both already use it for subscription tokens. The API holds a provider key in memory only during add, to validate and seal it, which is a brief new exposure on the internet-facing process. The API still does not call the provider to create or destroy a sandbox; P5.1 D6 still applies. This restates Q44 as a proposal owned by P7.1, without editing P7.1. [pass 1]

Phase 6's operator import and release check still need a provider key with image-write rights. Q51 proposes that the operator uses a stored connection on an operator organization, or a one-off key only on the operator's machine, and that the running worker tasks still have no provider environment variables. [pass 1]

### D10 — The key is never logged or returned, and it is scrubbed from events and errors

The add response, the list response, and every error body omit the key. The worker adds the opened key to the scrub list already required by P3.3 D6, so stored events cannot carry it. Provider errors and the API's own errors are scrubbed before they are written or returned, because a vendor message might echo a header (B-52). The CLI never prints the key after the hidden prompt. Operators must not enable request-body logging on the API, the tunnel, or a proxy in front of the add route (B-55). [pass 1]

## Invariants

- **L1 —** The plaintext provider key is never written to Postgres, to an event, to a log, to the CLI config, or to an API response. Only ciphertext is stored. [pass 1]
- **L2 —** The CLI never accepts the key as an argument, a flag, or a value on the command line. [pass 1]
- **L3 —** A worker process never assigns a customer's provider key to its process environment. [pass 1]
- **L4 —** Removing a connection never implicitly destroys or abandons provider machines; those actions stay explicit. [pass 1]

## Unresolved questions and blockers

| Id | Assumption or unknown | Source or evidence gap | Affected decision / blocked work | Resolution needed |
|----|-----------------------|------------------------|----------------------------------|-------------------|
| Q46 | Environment variables remain an optional operator fallback when the org has no stored connection, and a multi-org deploy must not set them (proposed), or they are dropped entirely | The owner asked not to need an environment variable; local single-org development still uses them today | D5 | Owner gate: A fallback, off when more than one org is served; B drop the environment variables |
| Q47 | Validate on add with a cheap read-only list call (proposed), or store the key without calling the provider | A failed validation blocks a typo; a provider outage would block add | D4 | Owner gate: A validate, and fail the add on error; B store without a call; C validate, with a way to skip |
| Q48 | Refuse `provider remove` while a non-destroyed machine still names that connection (proposed), or allow a force-remove that leaves instances at the provider, or destroy those instances as part of remove | Force-remove would leave unpaid machines; destroy-on-remove is a surprise side effect | D6, L4 | Owner gate: A refuse; B force-remove and warn; C destroy then remove |
| Q49 | Both the signed-in user and organization API keys can manage connections (proposed), or only the signed-in user | Connections are org resources; a CI log must never print a key | D3 | Owner gate: A both; B signed-in user only |
| Q50 | An optional YAML field `connection` names the connection; if it is omitted, the only connection for that provider is used, and several without a name fail the start (proposed) | P1.1 D7 has only `provider` today | D7 | Owner gate: A this rule and field name; B a different field name or a marked-default rule |
| Q51 | Phase 6 image import and cleanup use a stored connection that has image-write (and image-delete) scopes, or a one-off key only on the operator's machine (proposed), and the running worker still has no provider environment variables | P6.1 B-33 is still open and is owned by P6.1; this is a proposal only | D8, D9; P6.1 D4 | Owner gate in this phase or in P6.1: A stored named connection; B one-off operator key; C either |
| B-52 | Whether a provider error message or header echo includes the key | Official error catalogs were read; no live call was made | D10 | Scrub every error anyway; one failed-auth response per provider would confirm |
| B-53 | A read-only list call cannot prove `machines:write` or `machines:delete` (or E2B and Daytona create and delete rights) | InstaBox documents scopes per call; there is no documented "whoami" that returns scopes when calling with the key itself | D4, D8 | Accept first create and first destroy as the proof, or find a scopes endpoint |
| B-54 | Whether a replaced E2B or Daytona key in the same team or organization can manage machines created under the previous key | InstaBox documents workspace-scoped keys; E2B and Daytona docs were not read for key rotation | D6 | Vendor docs or one rotate-and-resume test per provider |
| B-55 | Whether the API, Cloudflare, the tunnel, or a reverse proxy records the add-route request body | Rift's tunnel body-logging settings are not documented (P7.1 B-43) | D10, L1 | Confirm logging settings before the first production add |
| B-56 | E2B and Daytona key format, expiry, permission bits and whether a cheap list call is enough to accept a key | InstaBox format and scopes are documented; the others were not fully inventoried | D4 | Vendor key docs, or one accepted and one refused key per provider |
| B-57 | Whether the InstaBox SDK version agentbase uses can disable Org Secrets and vault injection on create | InstaBox warns that `machines:write` can select workspace secrets; the current driver does not pass a disable flag | D5, D8 | SDK and create-options docs for the pinned version, or one create |
| B-58 | Daytona API-key permission names needed to list, create and delete sandboxes, and to create or delete snapshots | Daytona documents that keys carry permissions set in the dashboard; the exact set was not listed here | D4, D8, Q51 | Daytona API-key permission docs |

## Relevant cross-cutting concerns

**Trust.** The vault key is now the single secret that opens both subscription tokens and provider keys. Losing it means every organization must add its keys again, and there is still no vault-key rotation in v1 (P7.1 D4). **Blast radius.** A connection is org-wide: every agent in the organization that uses that provider can start machines in that provider account. **InstaBox Org Secrets.** A key with `machines:write` can select the workspace's Org Secrets for a new machine ([API keys](https://instabox.sh/docs/security/api-keys)). The create call should disable that injection when the SDK allows it (B-57). **Logging.** The add route carries the key in the body for one request; body logging is a leak (B-55). **Multi-tenant workers.** Per-call SDK options are what make one worker safe for many organizations (D5). [pass 1]

## Changelog

| Pass | Date | Status | Ids | Change | Rejected | Picked by |
|------|------|--------|-----|--------|----------|-----------|
| 1 | 2026-12-02 | draft | G1–G4, D1–D10, L1–L4, Q46–Q51, B-52–B-58 | New phase: org sandbox provider keys entered through the CLI and API, sealed in Postgres with the subscription vault, loaded by the worker instead of environment variables; extends P3.3, P1.2, P1.1, P4.1, P6.1 and P7.1 without editing them | D1: keeping keys only as worker environment values, or in Secrets Manager as P3.3 D1 and P7.1 D4 proposed. D2: a flag or argument for the key, which would appear in history and process lists. D5: setting the process environment in the worker, which would leak across organizations. D6: deleting provider machines on remove, or force-removing and leaving them running with no way to stop them | owner, t507u (add providers by putting an API key in, so the worker does not need an environment variable); D3–D10 detail proposed by designer, not reviewed |
| 2 | 2026-12-02 | implemented | G1–G4, D1–D10, L1–L4, Q46–Q50 | Built in the service: `sandbox_connections` (sealed with the vault), `POST/GET /providers` and `DELETE /providers/:provider?name=`, `agentbase provider add/list/remove` (hidden prompt, needs a terminal), a per-connection adapter the worker builds from one opened key (`src/worker/connections.ts`), and an optional `connection` field on the sandbox block and record. Gates taken as the proposed defaults: Q46 B (no environment-variable keys in the worker), Q47 A (validate, fail the add on error), Q48 A (refuse remove while a live machine names the connection), Q49 A (a person or an organization key), Q50 A (one connection is used by default; several need a name). Not built: D8 scope checks beyond the read call (B-53), the worker-side scrub of provider errors (D10; the add path is scrubbed), and Q51 (the release check reads each provider's own key variable on the operator's machine). No provider call was made to test this. Rejected: the environment-variable fallback (Q46 A), a probe-free add (Q47 B). | owner request, "implement P8.1 with zod and enums, no hardcoded variables, no dead logic"; Q46–Q50 defaults chosen by the implementer, to be confirmed |
