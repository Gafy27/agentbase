# Phase 18 — Launch planner and interactive Claude sessions

**Objective:** one planner builds a Claude Code launch for a turn and for an interactive terminal session (`npm run claude`), so an interactive session starts with the connectors, memory and permissions a turn has. The turn command does not change.

**Status:** draft (pass 2, 2026-12-10). Design only, not reviewed. Open: Q141, Q145. Blockers: B-128, B-129, B-130.

| Unit | Decides |
|------|---------|
| [P18.1 Launch planner](PHASE18_P18.1_LAUNCH_PLANNER.md) | One `planLaunch` for both modes; the harness adapter takes a mode. Amends P3.2. |
| [P18.2 Interactive sessions](PHASE18_P18.2_INTERACTIVE_SESSIONS.md) | Start, renew and end endpoints; `messages.kind` marks interactive messages; a sweep ends lost sessions; the CLI runs the returned command. Amends P2.1 and P1.3. |

**Build order:** P18.1 first (its snapshot test), then P18.2.

**Keeps its behaviour:** model proxy (P10.1), connector gateway (P12.1, P15.2), memory (P17.2), context epochs (P17.3).

**Not in this phase:** bots in interactive sessions, shared interactive sessions, interactive shells on providers other than InstaBox, Codex (B-122).

## Changelog

| Pass | Date | Change | Picked by |
|------|------|--------|-----------|
| 1 | 2026-12-10 | First pass: P18.1 and P18.2 written. | owner, brief of 2026-12-10 |
| 2 | 2026-12-10 | Simplified. Retired Q142–Q144 and B-131 (answered in the design, or out of scope). Removed the goals list (merged into invariants), the `shared` input field and the observed-code section. Added the `PROXIED[harness]` check to the start refusals. Q141, Q145 and B-128–B-130 stay open. | designer's cut, this chat (roast request) |
