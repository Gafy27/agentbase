# Phase 2 — Worker and crash recovery

Specs and tickets sit here. `prompts/` holds design and implementation session prompts, `history/` holds retired or absorbed docs, and `indexing/` holds the research notes for this phase.

Research index: [`indexing/README.md`](indexing/README.md).

**Objective:** Each message runs as one turn on a stateless worker; a worker crash loses no event and leaves no sandbox behind, and idle sandboxes pause or stop and resume on the next message.

**Status:** designing (2026-12-01). Architecture pass 1 written for P2.1. Next: owner answers Q8 and Q9, then architecture review.

## Boundaries

- Provider calls live in [P3.1](../phase-3/PHASE3_P3.1_SANDBOX_ADAPTERS.md); harness commands in [P3.2](../phase-3/PHASE3_P3.2_HARNESS_ADAPTERS.md).

| File | Role |
|------|------|
| `PHASE2_P2.1_TURN_WORKER.md` | **draft** (2026-12-01) P2.1 Turn worker — D1–D7, L1–L2; messages claimed with leases, harness output read from a log file by offset, machine row written before the sandbox, idle pause or stop with resume |
