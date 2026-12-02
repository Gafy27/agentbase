# Phase 1 — Agents and sessions API

Specs and tickets sit here. `prompts/` holds design and implementation session prompts, `history/` holds retired or absorbed docs, and `indexing/` holds the research notes for this phase.

Research index: [`indexing/README.md`](indexing/README.md).

**Objective:** A person signs up and logs in, then an organization applies and lists versioned agents from YAML specs and drives a chat session with one agent over REST, with a resumable event stream.

**Status:** designing (2026-12-02). Architecture pass 1 written for P1.1–P1.3; P1.4 adds built-in login (pass 1) and P1.2–P1.3 are amended. Next: owner answers Q1–Q7 and Q19–Q21, then architecture review.

## Boundaries

- Running a turn, leases and idle pause live in [Phase 2](../phase-2/README.md).
- Sandboxes, harnesses and credentials live in [Phase 3](../phase-3/README.md).

| File | Role |
|------|------|
| `PHASE1_P1.1_AGENT_SPEC.md` | **draft** (2026-12-01) P1.1 Agent spec — D1–D7, L1–L2; one YAML file with UAP field names, a SHA-256 of the canonical form as the version id, and sandbox provider, size and optional image |
| `PHASE1_P1.2_STORAGE_AND_KEYS.md` | **draft** (2026-12-02) P1.2 Storage, orgs and API keys — D1–D5, L1–L2; Postgres is the only store; users, login sessions, CLI tokens and keys stored as hashes |
| `PHASE1_P1.3_SESSION_API.md` | **draft** (2026-12-02) P1.3 Session API and event stream — D1–D6, L1–L2; six calls, four session states, SSE replayed from Postgres by event id; user or API-key auth |
| `PHASE1_P1.4_USERS_AND_AUTH.md` | **draft** (2026-12-02) P1.4 Users and built-in authentication — D1–D7, L1–L3; email and password, Argon2id, hashed server-side sessions, localhost CLI handoff, no external IdP |
