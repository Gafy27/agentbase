# Phase 14 — Sessions without agents

Specs and tickets sit here. `indexing/` holds the research notes for this phase.

Research index: [`indexing/README.md`](indexing/README.md).

**Objective:** A person starts a session with no agent. They may choose a sandbox type; if they do not, the org's default provider is used, and failing that the org's only provider connection. Every usable GitHub and Firecrawl connection the person or org has is wired into the session; a missing one is skipped, not a failed turn. Defaults for harness, model, instructions and permissions live in one place. An agent can be applied as an optional saved profile, called an automation. Each session has a model that any member can change, picked from a Postgres table of Claude and Codex models.

**Status:** designing (architecture pass 3, 2026-12-02). No open questions or blockers for v1. Next: an independent architecture review.

**Build order:** after P12.1 and P13.1, before Phase 15. Three slices in P14.1 D10.

## Boundaries

- Reverses P12.1 D13 / Q93 for session start: connections become automatic, and a profile's list becomes a narrowing. Edits none of P12.1.
- MCP connections and the SSRF guard are [Phase 15](../phase-15/README.md). Items cut from v1 are in the spec's Later list.
- No code is written in this phase.

| File | Role |
|------|------|
| `PHASE14_P14.1_SESSIONS_WITHOUT_AGENTS.md` | **draft** (pass 3, 2026-12-02) P14.1 Sessions without agents — G1–G7, D1–D11, L1–L5; reverses P12.1 Q93. Amended by P17.1 (2026-12-08): D7 automations removed, D11 a bot fixes its harness |
| `indexing/CURRENT_CODE_STATE.md` | **draft** (2026-12-02) research note, 22 findings with file and line |
