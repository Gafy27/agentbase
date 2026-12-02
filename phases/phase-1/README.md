# Phase 1 — Agents and sessions API

Specs and tickets sit here. `prompts/` holds design and implementation session prompts, `history/` holds retired or absorbed docs, and `indexing/` holds the research notes for this phase.

Research index: [`indexing/README.md`](indexing/README.md).

**Objective:** An org applies and lists versioned agents from YAML specs and drives a chat session with one agent over REST, with a resumable event stream.

**Status:** designing (2026-12-01). Architecture pass 1 written for P1.1–P1.3. Next: owner answers Q1–Q7, then architecture review.

## Boundaries

- Running a turn, leases and idle pause live in [Phase 2](../phase-2/README.md).
- Sandboxes, harnesses and credentials live in [Phase 3](../phase-3/README.md).

| File | Role |
|------|------|
| `PHASE1_P1.1_AGENT_SPEC.md` | **draft** (2026-12-01) P1.1 Agent spec — D1–D7, L1–L2; one YAML file with UAP field names, a SHA-256 of the canonical form as the version id, and sandbox provider, size and optional image |
| `PHASE1_P1.2_STORAGE_AND_KEYS.md` | **draft** (2026-12-01) P1.2 Storage, orgs and API keys — D1–D5, L1–L2; Postgres is the only store, keys stored as hashes, secret values never in Postgres |
| `PHASE1_P1.3_SESSION_API.md` | **draft** (2026-12-01) P1.3 Session API and event stream — D1–D6, L1–L2; six calls, four session states, SSE replayed from Postgres by event id |
