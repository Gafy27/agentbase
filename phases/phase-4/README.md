# Phase 4 — CLI

Specs and tickets sit here. `prompts/` holds design and implementation session prompts, `history/` holds retired or absorbed docs, and `indexing/` holds the research notes for this phase.

Research index: [`indexing/README.md`](indexing/README.md).

**Objective:** A developer connects a subscription once, applies and lists agents, chats with one agent with live events, and stops the chat, all from a terminal.

**Status:** designing (2026-12-01). Architecture pass 1 written for P4.1. Next: owner answers Q17 and Q18, then architecture review.

## Boundaries

- The API it calls lives in [P1.3](../phase-1/PHASE1_P1.3_SESSION_API.md); what `login` stores lives in [P3.3](../phase-3/PHASE3_P3.3_CREDENTIALS.md).

| File | Role |
|------|------|
| `PHASE4_P4.1_CLI.md` | **draft** (2026-12-01) P4.1 CLI — D1–D4; five commands (`login`, `agent apply`, `agent list`, `chat`, `stop`), Ctrl-C leaves a chat, reconnect by last event id |
