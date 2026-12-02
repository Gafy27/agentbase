# Phase 4 — CLI

Specs and tickets sit here. `prompts/` holds design and implementation session prompts, `history/` holds retired or absorbed docs, and `indexing/` holds the research notes for this phase.

Research index: [`indexing/README.md`](indexing/README.md).

**Objective:** A developer logs in, optionally connects a subscription once, applies and lists agents and named sandboxes, chats with one agent with live events, and stops the chat, all from a terminal.

**Status:** designing (2026-12-02). Architecture pass 4 of P4.1 adds `sandbox apply`, `sandbox list` and `sandbox delete`. Next: owner answers Q17, Q18, P1.4 Q19–Q21 and P1.3 Q22–Q23, then architecture review.

## Boundaries

- The API it calls lives in [P1.3](../phase-1/PHASE1_P1.3_SESSION_API.md). User `login` lives in [P1.4](../phase-1/PHASE1_P1.4_USERS_AND_AUTH.md). What `login claude` and `login codex` store lives in [P3.3](../phase-3/PHASE3_P3.3_CREDENTIALS.md).

| File | Role |
|------|------|
| `PHASE4_P4.1_CLI.md` | **draft** (2026-12-02) P4.1 CLI — D1–D4; `login` and `logout` for the person, `login claude` / `login codex` for a plan, plus agent and sandbox apply, list, chat and stop; Ctrl-C leaves a chat, reconnect by last event id |
