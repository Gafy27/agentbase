# Phase 6 — Predefined base image

Specs and tickets sit here. `indexing/` holds the research notes for this phase.

Research index: [`indexing/README.md`](indexing/README.md).

**Objective:** Every sandbox starts from one predefined image that has all tools installed (Claude Code, Codex, git, the GitHub CLI and the shell tools the adapter uses) and no sign-ins, because tokens are injected at run time. The spec's `image` selects another image, otherwise `agentbase-<tag>` is used. An operator can build, publish, verify, upgrade and clean up the image on InstaBox, E2B and Daytona by following one flow per provider.

**Status:** designing (2026-12-02). Architecture pass 1 written for P6.1. Nothing was built, published or called; provider facts come from documentation read 2026-12-02. Next: owner answers Q31–Q35, then the blockers B-33–B-40 are checked with one real import or build per provider, then an independent architecture review.

## Boundaries

- The service's base-image rule in [P3.1](../phase-3/PHASE3_P3.1_SANDBOX_ADAPTERS.md) D1 and the spec's `image` field in [P1.1](../phase-1/PHASE1_P1.1_AGENT_SPEC.md) D7 are extended here, not edited.
- How credentials reach a session is in [P3.3](../phase-3/PHASE3_P3.3_CREDENTIALS.md). The sandbox record that remembers the image tag is in [Phase 5](../phase-5/README.md).
- The recipe itself (`image/Dockerfile`) and the adapter code live in the code repository, not here. No code is written in this phase.

| File | Role |
|------|------|
| `PHASE6_P6.1_PREDEFINED_BASE_IMAGE.md` | **draft** (2026-12-02) P6.1 Predefined base image — G1–G4, D1–D8, L1–L3; Q31–Q35 and B-33–B-40 open; answers the flow part of P3.1 B-26; extends P3.1 D1, P1.1 D7, P1.2 D6, P3.3 |
