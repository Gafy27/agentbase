# Phase 8 — Sandbox provider connections

Specs and tickets sit here. `indexing/` holds the research notes for this phase.

Research index: [`indexing/README.md`](indexing/README.md).

**Objective:** A user adds, lists and removes the organization's InstaBox, E2B or Daytona API key through a CLI command and an API route. The key is entered on a hidden prompt, stored encrypted in Postgres with the same vault as subscription tokens, and never shown again. The worker loads that key when it creates or resumes a sandbox, so it does not need a provider environment variable.

**Status:** P8.1 implemented in the service (2026-12-02, changelog pass 2 of the spec). Not deployed; no provider, AWS or Cloudflare call was made. Gates Q46–Q50 were taken as the proposed defaults and need the owner's confirmation; Q51 is not built.

## Boundaries

- Model API keys, subscription logins and the model proxy stay in [P3.3](../phase-3/PHASE3_P3.3_CREDENTIALS.md). This phase adds an API only for sandbox provider keys and extends P3.3 D1 without editing it.
- The YAML `provider` field lives in [P1.1](../phase-1/PHASE1_P1.1_AGENT_SPEC.md). The optional connection name extends it here.
- The CLI commands extend [P4.1](../phase-4/PHASE4_P4.1_CLI.md). Adapter lifecycle stays in [P3.1](../phase-3/PHASE3_P3.1_SANDBOX_ADAPTERS.md).
- Image publish and cleanup stay in [Phase 6](../phase-6/README.md). Task definitions and Secrets Manager stay in [Phase 7](../phase-7/README.md). This phase states how both are affected and edits neither.
- No code or infrastructure file is written in this phase.

| File | Role |
|------|------|
| `PHASE8_P8.1_SANDBOX_PROVIDER_CONNECTIONS.md` | **draft** (2026-12-02) P8.1 sandbox provider connections — G1–G4, D1–D10, L1–L4; Q46–Q51 and B-52–B-58 open; extends P3.3 D1, P1.2 L1, P1.1 D7, P4.1, P6.1 D4 and B-33, P7.1 D4 and Q44 |
