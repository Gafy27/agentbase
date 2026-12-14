# Phase 11 — Chat display

Specs and tickets sit here. `indexing/` holds the research notes for this phase.

Research index: [`indexing/README.md`](indexing/README.md).

**Objective:** The terminal chat reads like Claude Code's own: the agent's text, each tool call with a one-line summary of its arguments, and each tool's output under it, cut to a few lines with a flag to show all. It works the same for Claude Code and Codex agents, because the harness adapters write one neutral payload per event kind and the CLI prints only that.

**Status:** implemented (2026-12-02, pass 2 of P11.1). Code: `src/cli/render.ts`, the payload schemas in `src/storage/entities.ts`, both harness adapters, `chat --full`. Gates answered by the implementer, awaiting owner confirmation. Not run against the real harnesses: a real run of each pinned harness settles B-68–B-71.

## Boundaries

- The CLI's commands, login and reconnect stay in [P4.1](../phase-4/PHASE4_P4.1_CLI.md); this phase changes only what `chat` prints and how it is told about the `--full` flag.
- How a harness is started and how a log line becomes an event stays in [P3.2](../phase-3/PHASE3_P3.2_HARNESS_ADAPTERS.md) and [P2.1](../phase-2/PHASE2_P2.1_TURN_WORKER.md); this phase changes the payloads the adapters write and, if Q65 is accepted, lets `parse` return a list.
- The event kinds and the stream stay in [P1.3](../phase-1/PHASE1_P1.3_SESSION_API.md). No new kind, route or table.
- Markdown, diffs, a spinner, thinking text, cost totals, in-place expansion and approving tool calls are out of scope.
| File | Role |
|------|------|
| `PHASE11_P11.1_CHAT_DISPLAY.md` | **implemented** (pass 2, 2026-12-02) P11.1 Chat display — G1–G4, D1–D8, L1–L2; Q65–Q69 answered, B-68–B-71 open; extends P4.1 D2–D3, P3.2 and P1.3 D6 |
