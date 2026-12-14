# Phase 13 — Claude Code-style CLI chat and a global install

Specs and tickets sit here. `indexing/` holds the research notes for this phase.

Research index: [`indexing/README.md`](indexing/README.md).

**Objective:** The CLI chat feels like Claude Code: a full-screen terminal interface with a prompt box, streaming output, the P11.1 tool-call layout, slash commands, a status line, keyboard shortcuts and interrupt. From inside that chat, and from the command line, a person can start a new session, resume or continue a past one, list sessions and pick one. The command is `agentbase chat`, and `agentbase` with no arguments opens the same chat. After a one-time global install — a published package, or a standalone binary and install script — the person runs `agentbase` directly and does not use a package runner.

**Status:** designing (2026-12-02). Architecture pass 1 written for P13.1. The agentbase code on `main` and Claude Code's public pages were read the same day; nothing was published, compiled or run. Today's code already has a `chat` command and no `--chat` flag; the work is the interface, in-chat session flow and the install. Next: owner answers Q101–Q115, then an independent architecture review.

**Build order:** after P11.1's transcript layout, which this phase reuses, and in the slice order of P13.1 D12, with a global `agentbase` command first.

## Boundaries

- The transcript layout and neutral payloads stay in [P11.1](../phase-11/PHASE11_P11.1_CHAT_DISPLAY.md). Leave versus stop, and reconnect, stay in [P4.1](../phase-4/PHASE4_P4.1_CLI.md). This phase extends them and answers P4.1 Q18 as both a package and a binary, without editing those files.
- A session list and a cancel-turn call are proposed for [P1.3](../phase-1/PHASE1_P1.3_SESSION_API.md) and are not written into it here. Who may see session content stays in [P9.1](../phase-9/PHASE9_P9.1_MEMBERSHIPS_USERS_ORGS_ACCOUNTS.md) D5.
- A web or desktop client, a scripted status line, message queueing, and Homebrew or WinGet in the first slices are out of scope.
- No code or schema file is written in this phase.

| File | Role |
|------|------|
| `PHASE13_P13.1_CLI_TUI_AND_GLOBAL_INSTALL.md` | **draft** (2026-12-02) P13.1 Claude Code-style CLI chat and a global install — G1–G5, D1–D12, L1–L6; Q101–Q115 and B-95–B-106 open; extends P4.1 and P11.1; proposes a session list and cancel-turn without editing P1.3 |
