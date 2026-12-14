# Phase 17 — Bots with memory

Specs sit here. `indexing/` holds the research notes for this phase.

Research index: [`indexing/README.md`](indexing/README.md).

**Objective:** a person makes a bot from a name, a harness (Claude Code or Codex) and a model, with no instructions and no YAML. They chat with it on the connections they already have. The bot keeps notes, recalls them, searches its earlier chats, and clears its context window without losing the thread.

**Status:** designing (pass 4, 2026-12-08). Simplified in pass 4: cuts are listed in each spec's changelog. One owner question is open: B-125 (P17.2, whether `session_search` also excludes bot replies; built as A). Q140 is decided: recall reads only the person's own chat messages. Blockers: B-118 and B-124 (P17.2), B-120, B-121, B-126 and B-127 (P17.3), B-122 (P17.1, Codex). Next: owner confirms the pass-4 cuts, then an independent architecture review per spec.

## Boundaries

- Connector planning, placeholders, and the gateway live in P15.1 and P15.2. P17.1 and P17.2 reuse them.
- Named sandboxes and idle pause live in P5.1 and P2.1. A bot's chats use the session's sandbox.
- Routines, schedules, shared bots, and rooms are not in this phase.

| File | Role |
|------|------|
| `PHASE17_P17.1_BOTS.md` | **draft** (2026-12-08) P17.1 Bots — D1–D7, L1–L2. A bot is a row: name, harness, and model, all required, with no instructions. Each turn inherits the sender's connections. Bots replace automations and the agent YAML spec. Amends P1.1, P14.1 D7 and D11 |
| `PHASE17_P17.2_MEMORY.md` | **implemented** (pass 7, 2026-12-09; deviations in its changelog) P17.2 Memory — D1–D7, L1–L3. Notes in Postgres in two scopes, an untrusted flag for outside content, a snapshot per epoch, recall of notes and the person's own earlier messages in the message (Q140 B), `session_search` on demand, served as a `memory` connector |
| `PHASE17_P17.3_CONTEXT_EPOCHS.md` | **draft** (2026-12-08) P17.3 Context epochs — D1–D7, L1–L5. Clearing the context window starts a new harness session between turns, from a snapshot and a brief. A summary from `claude-haiku-5-5` (low effort) starts early in the background, so no turn waits for it. A `PreCompact` hook rebuilds memory. Messages sent during a turn are queued. Amends P1.3 D4 |
