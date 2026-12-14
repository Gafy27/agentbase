# Claude Code's interactive chat: entry, sessions, keys and commands

**Kind:** module
**Source:** Anthropic documents read 2026-12-02: [CLI reference](https://code.claude.com/docs/en/cli-reference), [Manage sessions](https://code.claude.com/docs/en/sessions), [Interactive mode](https://code.claude.com/docs/en/interactive-mode), [Commands](https://code.claude.com/docs/en/commands), [Fullscreen rendering](https://code.claude.com/docs/en/fullscreen), [Customize your status line](https://code.claude.com/docs/en/statusline). Ink's public listing of Claude Code: [Ink README](https://github.com/vadimdemedes/ink).
**Concerns:** the Phase 13 objective: a chat that feels like Claude Code, including starting and switching sessions from inside it.
**Verdict axis:** live
**Status:** draft

**Question:** How does Claude Code start an interactive chat, resume or switch sessions, and what keys and slash commands does that chat use?

## Answer in plain language

A bare `claude` command opens an interactive session in the terminal. A phrase after the command is the first prompt. A continue flag reopens the most recent session in the current directory. A resume flag opens a session picker, or a named or identified session. Inside a session, a resume command, with continue as an alias, opens the same picker and can switch to another session without quitting. A clear command starts a new conversation. Exit or quit leaves the interface; a running session can keep going. [S]

The fullscreen renderer draws on the terminal's alternate screen, like a full-screen terminal program, and can be chosen with a tui command. Escape interrupts the current response and keeps the work so far. Ctrl-C interrupts, then clears the prompt, then exits on a second press. A slash at the start of the prompt opens a filterable command menu. Claude Code also has a customizable status line that runs a user script; the built-in footer badges are separate. [S]

The public Ink project lists Claude Code as a user of Ink. Official pages describe the two renderers and, as of the native binary, a command that no longer starts Node. They do not name Ink as the current runtime (P13.1 B-95). [S, G]

## Why it matters for this project

It is the reference for [P13.1](../PHASE13_P13.1_CLI_TUI_AND_GLOBAL_INSTALL.md) D1, D3, D4, D6, D7 and D8. Agentbase cannot copy directory-scoped "most recent" sessions or a local transcript file, and it must add a list call and a cancel-turn call before resume and Escape can match this behavior. [I]

## How it works

From a shell, the person types the bare command, or the continue or resume flag. The interface fills the terminal. Typing a slash filters commands. Choosing resume in the menu shows a list that can be searched and opened. Interrupting a turn does not end the session. [S]

## Key findings and evidence

| Claim | Source |
|-------|--------|
| Bare command starts an interactive session; a phrase is the first prompt | CLI reference [S] |
| Continue reopens the most recent session in the current directory; resume opens a picker or a named session | CLI reference; Manage sessions [S] |
| In-session resume (continue is an alias) opens the picker and can switch sessions | Commands; Manage sessions [S] |
| Escape interrupts and keeps work; Ctrl-C interrupts, clears, then exits | Interactive mode [S] |
| Slash commands are recognized only at the start of a message | Commands [S] |
| Fullscreen uses the alternate screen; a tui command switches renderer | Fullscreen rendering [S] |
| The status line can be a user script above built-in footer badges | Status line [S] |
| Ink's README lists Claude Code; official pages do not name Ink for the current binary | Ink README; Setup; week 16 notes [S] |

## Limits and unknowns

Pages were not run against a live binary. Terminal differences for Shift-Enter are documented by Anthropic and not re-tested here (P13.1 B-98). [G]

## Research recommendation

**Recommendation:** adopt the entry, picker, interrupt and a small command set; adapt "most recent" to the active org; do not copy the scripted status line or compact in v1.
**Considered:** matching every Claude Code command (rejected as out of scope).
**Why / consequences:** the chat feels familiar; the API gaps are explicit.
**Do not copy:** treating the working directory as the session key.

## Technical references

### Source documentation

See the Source line.

### File map

#### P0 — read first

| File / source | What question it helps verify |
|---------------|-------------------------------|
| Manage sessions | Flags, picker, in-session resume |
| Interactive mode | Keys and interrupt |
| Commands | The slash menu |

#### Skip

| Path / source | Why it is outside this question |
|---------------|---------------------------------|
| Vim mode, voice input, hooks | Not in v1 |

### See also

[P13.1](../PHASE13_P13.1_CLI_TUI_AND_GLOBAL_INSTALL.md) D1, D3, D4, D6–D8; [CLAUDE_CODE_INSTALL.md](CLAUDE_CODE_INSTALL.md).
