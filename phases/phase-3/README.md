# Phase 3 — Sandbox, harness and credentials

Specs and tickets sit here. `prompts/` holds design and implementation session prompts, `history/` holds retired or absorbed docs, and `indexing/` holds the research notes for this phase.

Research index: [`indexing/README.md`](indexing/README.md).

**Objective:** A turn runs Claude Code or Codex in an E2B, Daytona or InstaBox sandbox started from the service's base image, with an org API key or the user's subscription login bound for each run through a model proxy (the sandbox sees only a placeholder).

**Status:** designing (2026-12-02). Architecture pass 1 written for P3.1–P3.3; pass 2 amends P3.2 (Q12 evidence) and P3.3 (model-proxy injection) from the OpenComputer source study. Next: owner answers Q9–Q16 (Q14 is a legal gate), then architecture review.

## Boundaries

- When turns start, resume and pause lives in [Phase 2](../phase-2/README.md).
- The spec fields that select provider, size and harness live in [P1.1](../phase-1/PHASE1_P1.1_AGENT_SPEC.md).

| File | Role |
|------|------|
| `PHASE3_P3.1_SANDBOX_ADAPTERS.md` | **draft** (2026-12-01) P3.1 Base image and sandbox adapters — D1–D5, L1; one pinned base image, a small adapter per provider for E2B, Daytona and InstaBox |
| `PHASE3_P3.2_HARNESS_ADAPTERS.md` | **draft** (2026-12-02) P3.2 Harness adapters — D1–D6, L1; one headless process per message still proposed (Q12 open); OpenComputer cited as evidence for a warm long-lived process with idle exit |
| `PHASE3_P3.3_CREDENTIALS.md` | **draft** (2026-12-02) P3.3 Credentials — D1–D6; values only in a secret manager; a model proxy holds the real credential; one-time Claude and Codex subscription login owned by the API key that connected it; legal gate Q14 |
