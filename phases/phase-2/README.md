# Phase 2 — Worker and crash recovery

Specs and tickets sit here. `prompts/` holds design and implementation session prompts, `history/` holds retired or absorbed docs, and `indexing/` holds the research notes for this phase.

Research index: [`indexing/README.md`](indexing/README.md).

**Objective:** Each message runs as one turn on a stateless worker; a worker crash loses no event and leaves no sandbox behind. Idle tracking is per sandbox: pause or stop happens only when every session on that sandbox is idle, and a later message resumes the same machine.

**Status:** designing (2026-12-02). Architecture pass 2 of P2.1 adds shared-sandbox first-use create and per-sandbox idle. Next: owner answers Q8 and Q9, then architecture review.

## Boundaries

- Provider calls live in [P3.1](../phase-3/PHASE3_P3.1_SANDBOX_ADAPTERS.md); harness commands in [P3.2](../phase-3/PHASE3_P3.2_HARNESS_ADAPTERS.md).

| File | Role |
|------|------|
| `PHASE2_P2.1_TURN_WORKER.md` | **draft** (2026-12-02) P2.1 Turn worker — D1–D7, L1–L2; messages claimed with leases, harness output read from a log file by offset, sandbox row written before the provider machine, idle tracking per sandbox |
