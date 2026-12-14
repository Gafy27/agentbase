# Phase 17 research index

Status: **draft** (2026-12-08). Research only; nothing here is a design decision.

**Objective:** know how a bot can be made without declaring connections, keep memory across chats, and clear its context window while it still runs on Claude Code or Codex.

**Exit criteria:** an agent can explain, from these notes, how notes are loaded, recalled and searched, and how a fresh harness session continues a long chat, with a source for each claim.

**Locked defaults** (2026-12-08, owner, this chat): a bot is not an automation. Connections are inherited from the person and the org, not declared at creation. The existing harness stays. Memory lets the bot clear its context and use notes and search over conversations. A bot is created by choosing its harness, Claude Code or Codex. A bot has no instructions, and the agent YAML spec is removed. dusk bot is inspiration only: its code is PolyForm Noncommercial and is not copied.

**Open research:** the Claude Code `-p` result-line `usage` fields (P17.3 B-120); Postgres full-text search for Spanish and mixed-language text (P17.2 B-118).

**Entrypoints and reading order:** the note below, then `src/worker/turn.ts`.

**Research order:** public docs on the live web. agentbase's own source wins on conflict.

| Note | Question | Status |
|------|----------|--------|
| [`DUSKBOT_BOTS_AND_MEMORY.md`](DUSKBOT_BOTS_AND_MEMORY.md) | How does dusk bot give bots memory, notes and chat search on a sign-in harness, and what fits agentbase? | **draft** (2026-12-08) |
