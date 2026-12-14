# Current code state: the chat command, the line-reader interface and the missing global install

**Kind:** module
**Source:** `Gafy27/agentbase` on GitHub, branch `main`, HEAD 62848fd (read-only fetch 2026-12-02): `src/cli/main.ts`, `src/cli/chat.ts`, `src/cli/render.ts`, `src/cli/cli.test.ts`, `package.json`, `src/api/server.ts`.
**Concerns:** the Phase 13 objective: a Claude Code-style chat, a real chat command, and a global install.
**Verdict axis:** live
**Status:** draft

**Question:** How does a person start a chat today, what does the interface do, and what would have to change for a global `agentbase` command and an in-chat session switcher?

## Answer in plain language

The CLI already has a `chat` command, not a `--chat` flag. It takes an agent name or a session id, and an optional `--full` flag from P11.1. The person typically starts it by running the project's `cli` script, because the package file is private and has no binary entry, so a global install would not put `agentbase` on the path. With no arguments the program prints a usage list and exits. [S]

The chat itself is a line reader. Each typed line is one message. The transcript uses the P11.1 layout. Ctrl-C or Ctrl-D leaves and the session keeps running. There is no slash-command menu, no session picker, no status line and no way to start a second session without leaving. The API can create, read, message and stop a session, and can stream its events; it has no list of sessions and no call that cancels only the current turn. [S]

## Why it matters for this project

[P13.1](../PHASE13_P13.1_CLI_TUI_AND_GLOBAL_INSTALL.md) can keep the `chat` command and the P11.1 renderer, and has to add a binary entry, a list call, a cancel-turn call and a new interface around the transcript. The owner's request for a command rather than a flag is already how the code is shaped; the missing pieces are the interface, the in-chat session flow and the install. [I]

## How it works

The command table maps `chat` to a function that requires a target. If the target is a session id it reconnects; otherwise it asks for a first line and creates a session. A prompt loop and an event follower run together. Leaving closes the line reader and prints the session id so the person can come back with `chat` and that id. [S]

## Key findings and evidence

| Claim | Source |
|-------|--------|
| The command is `chat`, with `--full` as a flag, and no `--chat` flag | `src/cli/main.ts` [S] |
| No arguments prints usage of the command table and exits | `src/cli/main.ts` `run` [S] |
| The package file is private, version 0.0.0, with a `cli` script and no binary entry | `package.json` [S] |
| The chat is a line reader; Ctrl-C and Ctrl-D leave; the session keeps running | `src/cli/chat.ts` [S] |
| Session routes are create, read, message, stop and events; there is no list | `src/api/server.ts` [S] |

## Limits and unknowns

Read through GitHub only; nothing was run. The package name's availability is in the install note, not here. [G]

## Research recommendation

**Recommendation:** adapt: keep the `chat` command and the renderer; add a binary entry, a list and cancel-turn, and a full-screen frame.
**Considered:** introducing a `--chat` flag (rejected; the command already exists).
**Why / consequences:** the owner's command request is already met in shape; install and the interface are the work.
**Do not copy:** documenting `npm run` as the way a user starts a chat.

## Technical references

### Source documentation

See the Source line.

### File map

#### P0 — read first

| File / source | What question it helps verify |
|---------------|-------------------------------|
| `src/cli/main.ts` | Commands and flags |
| `src/cli/chat.ts` | The line-reader loop |
| `package.json` | The missing binary entry |

#### Skip

| Path / source | Why it is outside this question |
|---------------|---------------------------------|
| `src/cli/render.ts` | Covered by P11.1 |

### See also

[P13.1](../PHASE13_P13.1_CLI_TUI_AND_GLOBAL_INSTALL.md) D3, D5, D10, D11; [P4.1](../../phase-4/PHASE4_P4.1_CLI.md); [P11.1](../../phase-11/PHASE11_P11.1_CHAT_DISPLAY.md).
