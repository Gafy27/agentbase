# Phase 13 research index

Status: **draft** (2026-12-02). Research only; nothing here is a design decision.

**Objective:** know what the agentbase CLI does today (the `chat` command, the line-reader interface, the package file), how Claude Code's interactive chat starts and switches sessions, and how Claude Code is installed, so [P13.1](../PHASE13_P13.1_CLI_TUI_AND_GLOBAL_INSTALL.md) rests on checked facts.

**Exit criteria:** an agent can say, with a source, that today's entry is a `chat` command and not a `--chat` flag; what the line-reader chat can and cannot do; which Claude Code flags and in-session commands start or switch sessions; and how Claude Code ships a command on the path.

**Locked defaults** (2026-12-02, owner, t521u): a CLI in Claude Code's style; start and switch sessions from inside the chat; a chat command rather than a flag; a global install so the person does not run a package runner. Design only, as a draft, with no code.

**Open research:** P13.1 B-95–B-106.

**Entrypoints and reading order:** the code state, then Claude Code's interactive chat, then how it is installed.

**Research order:** the agentbase repository `Gafy27/agentbase`, branch `main`, HEAD 62848fd, read-only; then Claude Code's public pages and the public package index, read on the live web 2026-12-02. No account was created, no package was published, no paid API was called, and the Claude Code binary was not run.

| Note | Question | Status |
|------|----------|--------|
| [`CURRENT_CODE_STATE.md`](CURRENT_CODE_STATE.md) | How does a person start a chat today, and what is missing for a global command and an in-chat switcher? | **draft** (2026-12-02) |
| [`CLAUDE_CODE_CLI_UX.md`](CLAUDE_CODE_CLI_UX.md) | How does Claude Code start a chat, resume or switch sessions, and which keys and commands does that use? | **draft** (2026-12-02) |
| [`CLAUDE_CODE_INSTALL.md`](CLAUDE_CODE_INSTALL.md) | How does Claude Code put a command on the path, and what can agentbase copy? | **draft** (2026-12-02) |
