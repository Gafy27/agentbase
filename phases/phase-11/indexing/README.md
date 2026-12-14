# Phase 11 research index

Status: **draft** (2026-12-02). Research only; nothing here is a design decision.

**Objective:** know what `chat` prints for each event today, and what Claude Code and Codex put in their text, tool, subagent and denial events, so [P11.1](../PHASE11_P11.1_CHAT_DISPLAY.md) can give both harnesses one Claude Code style display.

**Exit criteria:** an agent can say, from these notes, which event shapes each adapter stores today, which fields each harness provides for a tool call, a tool result, a subagent and a denial, which gaps are confirmed by a source and which are not, and what P11.1 still needs a real run for.

**Locked defaults** (2026-12-02, owner, request of this date): the chat should show the agent's text, each tool call and each tool output, like the Claude Code terminal, for any harness.

**Open research:** P11.1 B-68–B-71 (each needs a real run of a pinned harness).

**Entrypoints and reading order:** what the chat prints today, then the harness event shapes.

**Research order:** the agentbase working tree (read-only), then the vendors' own definitions and docs on the live web read 2026-12-02. No harness, sandbox or provider was run and no paid API was used.

| Note | Question | Status |
|------|----------|--------|
| [`WHAT_CHAT_PRINTS_TODAY.md`](WHAT_CHAT_PRINTS_TODAY.md) | For each event kind, what does an adapter store and what does `chat` print, for Claude Code and for Codex? | **draft** (2026-12-02) |
| [`HARNESS_EVENT_SHAPES.md`](HARNESS_EVENT_SHAPES.md) | What fields do Claude Code's stream-json lines and Codex's JSONL items carry for text, tool calls, results, subagents and denials? | **draft** (2026-12-02) |
