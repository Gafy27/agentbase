# Phase 1 — Agents and sessions API

Specs and tickets sit here. `prompts/` holds design and implementation session prompts, `history/` holds retired or absorbed docs, and `indexing/` holds the research notes for this phase.

Research index: [`indexing/README.md`](indexing/README.md).

**Objective:** A person signs up and logs in, then an organization applies and lists versioned agents and named sandboxes from YAML specs and drives a chat session with one agent over REST, with a resumable event stream.

**Status:** designing (2026-12-02). Architecture drafts written for P1.1–P1.4; shared sandboxes amend P1.1–P1.3. Next: owner answers Q1–Q6, Q19–Q23 (Q7 is answered), then architecture review.

## Boundaries

- Running a turn, leases and idle pause live in [Phase 2](../phase-2/README.md).
- Sandboxes, harnesses and credentials live in [Phase 3](../phase-3/README.md).

| File | Role |
|------|------|
| `PHASE1_P1.1_AGENT_SPEC.md` | **draft** (2026-12-02) P1.1 Agent spec — D1–D7, L1–L2; one YAML file with UAP field names, a SHA-256 of the canonical form as the version id, an optional named sandbox id, or provider, size and optional image. Amended by P17.1 (2026-12-08): the agent YAML spec is retired |
| `PHASE1_P1.2_STORAGE_AND_KEYS.md` | **draft** (2026-12-02) P1.2 Storage, orgs and API keys — D1–D6, L1–L2; Postgres is the only store; users, login sessions, CLI tokens, keys and sandboxes stored as org-scoped rows |
| `PHASE1_P1.3_SESSION_API.md` | **draft** (2026-12-02) P1.3 Session API and event stream — D1–D7, L1–L2; agent and session calls, a small sandbox API, four session states, SSE replayed from Postgres by event id; user or API-key auth. Amended by P17.3 (2026-12-08): D4, a message sent during a turn is queued |
| `PHASE1_P1.4_USERS_AND_AUTH.md` | **draft** (2026-12-02) P1.4 Users and built-in authentication — D1–D7, L1–L3; email and password, Argon2id, hashed server-side sessions, localhost CLI handoff, no external IdP |
