# Phase 5 — Shared sandboxes

Specs and tickets sit here. `indexing/` holds the research notes for this phase.

Research index: [`indexing/README.md`](indexing/README.md).

**Objective:** Several agents and sessions of one organization run in one named sandbox with a user-chosen id, each session with its own working folder and harness process. The machine is created on first use, and it pauses only when no session in it is active.

**Status:** designing (2026-12-02). Architecture pass 1 written for P5.1 as a standalone phase. It restates the shared-sandbox text that passes of P1.1–P4.1 already carry and extends it. It edits none of them. Next: owner answers Q24–Q30 (and P1.3's Q22 and Q23), then an independent architecture review.

## Boundaries

- The sandbox record's storage rows live in [P1.2](../phase-1/PHASE1_P1.2_STORAGE_AND_KEYS.md), and the agent spec's sandbox block in [P1.1](../phase-1/PHASE1_P1.1_AGENT_SPEC.md). This phase extends both without editing them.
- When a turn starts and when a worker pauses is in [Phase 2](../phase-2/README.md). Provider calls and shell process control are in [P3.1](../phase-3/PHASE3_P3.1_SANDBOX_ADAPTERS.md).
- Which image a sandbox starts from lives in [Phase 6](../phase-6/README.md).
- The CLI commands extend [P4.1](../phase-4/PHASE4_P4.1_CLI.md).

| File | Role |
|------|------|
| `PHASE5_P5.1_SHARED_SANDBOXES.md` | **draft** (2026-12-02) P5.1 Shared sandboxes — G1–G3, D1–D8, L1–L3; Q24–Q30 and B-29–B-32 open, B-28 narrowed; extends P1.1 D7, P1.2 D6, P1.3 D5 and D7, P2.1 D4 and D5, P3.1 D2 and D6, P4.1 |
