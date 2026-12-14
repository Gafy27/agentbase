# Phase 8 research index

Status: **draft** (2026-12-02). Research only; nothing here is a design decision.

**Objective:** know how the existing vault already stores subscription tokens, how InstaBox, E2B and Daytona accept and scope API keys, whether their SDKs take a key per call, and how that changes Phase 6 image publish and Phase 7 secrets, so [P8.1](../PHASE8_P8.1_SANDBOX_PROVIDER_CONNECTIONS.md) can replace worker environment variables with org-stored connections.

**Exit criteria:** an agent can describe the vault, the subscription table, and the scrubber with source paths; can name a cheap validation call and the InstaBox scopes a running-sandbox key needs, each with a vendor page; can say how each SDK takes a key without setting the process environment; and can list what Phase 6 and Phase 7 would stop putting in Secrets Manager.

**Locked defaults** (2026-12-02, owner, t507u): the user adds a sandbox provider by putting an API key into the service, so the worker does not have to have that key as an environment variable. The key is stored encrypted per organization in Postgres with the same vault as subscription tokens.

**Open research:** P8.1 B-52–B-58.

**Entrypoints and reading order:** the vault and sealed storage, then provider key scopes and validation, then per-call SDK keys, then the Phase 6 and Phase 7 fit.

**Research order:** the agentbase repository on GitHub main (HEAD 4fedbf1, 2026-12-02 11:46 ART, read-only), then the vendors' official documentation on the live web read 2026-12-02. No provider, AWS or Cloudflare call was made, no token or secret value was read, and no paid API was used.

| Note | Question | Status |
|------|----------|--------|
| [`VAULT_AND_SEALED_STORAGE.md`](VAULT_AND_SEALED_STORAGE.md) | How does the existing vault store subscription tokens, and what does that mean for sealing provider keys in Postgres? | **draft** (2026-12-02) |
| [`PROVIDER_KEYS_SCOPES_AND_VALIDATION.md`](PROVIDER_KEYS_SCOPES_AND_VALIDATION.md) | What scopes does an InstaBox, E2B or Daytona key need, and which cheap read-only call can check one when it is added? | **draft** (2026-12-02) |
| [`SDK_PER_CALL_KEYS.md`](SDK_PER_CALL_KEYS.md) | Can each provider SDK take a key as a call or constructor option, so one worker can serve many organizations? | **draft** (2026-12-02) |
| [`PHASE6_AND_PHASE7_FIT.md`](PHASE6_AND_PHASE7_FIT.md) | How do org-stored provider keys change Phase 6 image publish and Phase 7 Secrets Manager? | **draft** (2026-12-02) |
