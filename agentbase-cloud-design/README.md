# agentbase cloud tier — design

This is the commercial layer, kept outside the public OSS repository on purpose. It is design only: no product code. Its layout follows Gabriel's factory kit (`factory-latest.zip`: `policy/design.md`, `policy/phases.md`, `templates/DESIGN_DOC.md`):
- three passes per unit (architecture, then program, then tickets);
- a research folder per phase;
- independent review rounds (up to three) before BINDING.

Source read: Gafy27/agentbase `main@a07fdb1` (2026-12-15, Buenos Aires). That is the OSS merge `5b48ddc` plus two desktop commits and "Replace the tool gateway with Composio".

## Plan

| Phase | Objective | Status |
|-------|-----------|--------|
| [Phase 1](phase-1/README.md) | A signed-in desktop user gets managed machines with our git apps and Composio tools, while self-hosted mode stays login-free | designing (2026-12-15): five architecture specs are draft; independent review not yet run; program and tickets passes wait for BINDING |

## Cross-phase documents

| File | Role |
|------|------|
| [ADR_FIXED_DECISIONS.md](ADR_FIXED_DECISIONS.md) | One ADR stub per fixed decision F1–F8 (brief deliverable 7) |
| [OPEN_QUESTIONS.md](OPEN_QUESTIONS.md) | Q1–Q18: every decision the brief did not give, with options and a recommendation; none picked |
| [CODE_CONFLICTS.md](CODE_CONFLICTS.md) | C1–C13: where the fixed decisions or brief disagree with the code, with file paths |
| [BUILD_PLAN.md](BUILD_PLAN.md) | Ordered build plan: week 1 for one user, and what waits (brief deliverable 6) |

## Where each brief deliverable is

| Brief deliverable | Location |
|-------------------|----------|
| 1. Machine lifecycle state machine | [P1.2](phase-1/PHASE1_P1.2_MACHINE_LIFECYCLE.md) D1, D2, D4 |
| 2. DDL, indexes, one RLS line per table | [Schema appendix](phase-1/appendix/SCHEMA_DDL.md); the table meanings are in [P1.3](phase-1/PHASE1_P1.3_DATA_MODEL_AND_WORKER_API.md) |
| 3. Worker route list | [P1.3](phase-1/PHASE1_P1.3_DATA_MODEL_AND_WORKER_API.md), edge route list |
| 4. Reconcile cron jobs and job-row contract (provisioner loop deferred by Gabriel) | [P1.2](phase-1/PHASE1_P1.2_MACHINE_LIFECYCLE.md) D5, D6 |
| 5. Failure modes | [phase-1/FAILURE_MODES.md](phase-1/FAILURE_MODES.md) |
| 6. Build plan | [BUILD_PLAN.md](BUILD_PLAN.md) |
| 7. ADR stubs | [ADR_FIXED_DECISIONS.md](ADR_FIXED_DECISIONS.md) |
| Desktop upgrade flow (Gabriel) | [P1.1](phase-1/PHASE1_P1.1_CLOUD_TIER_AND_DESKTOP_UPGRADE.md) |

## The one exception to "no code"

The brief asks for exact DDL, which conflicts with Gabriel's standing rule that design documents contain no code. The DDL and RLS policies sit alone in [phase-1/appendix/SCHEMA_DDL.md](phase-1/appendix/SCHEMA_DDL.md). No other file contains code, signatures or snippets.
