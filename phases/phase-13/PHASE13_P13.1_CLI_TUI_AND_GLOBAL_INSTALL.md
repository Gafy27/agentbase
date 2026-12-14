# P13.1 A Claude Code style terminal chat, and a globally installed CLI

Status: draft (architecture pass 1, 2026-12-02). Not reviewed. No D is BINDING. Gates Q101–Q115 open. Blockers B-95–B-106 open.
Extends: [P4.1](../phase-4/PHASE4_P4.1_CLI.md) D2 and D3 (leave versus stop, reconnect) and answers its Q18 (npm package or a single binary) as both; [P11.1](../phase-11/PHASE11_P11.1_CHAT_DISPLAY.md) D1–D7 (neutral payloads and the transcript layout). It edits none of them.
Proposes revisions (not edited there): [P1.3](../phase-1/PHASE1_P1.3_SESSION_API.md) gains a session list and a cancel-turn call, so the picker and an Esc interrupt can exist. The agent file and the API of other phases are unchanged.
Depends on: [P1.3](../phase-1/PHASE1_P1.3_SESSION_API.md) for sessions and the event stream, [P1.4](../phase-1/PHASE1_P1.4_USERS_AND_AUTH.md) for login, [P9.1](../phase-9/PHASE9_P9.1_MEMBERSHIPS_USERS_ORGS_ACCOUNTS.md) D5 for who may see session content.
Research: [what the CLI does today](indexing/CURRENT_CODE_STATE.md), [Claude Code's interactive chat](indexing/CLAUDE_CODE_CLI_UX.md), [how Claude Code is installed](indexing/CLAUDE_CODE_INSTALL.md).

## Design explained

Today a person chats by running the project script and the `chat` command, with an agent name or a session id. The terminal is a line-at-a-time prompt. There is no way to start or switch sessions from inside the chat, and the command is not on the person's path, so they cannot just type `agentbase`. The owner asked for a chat that feels like Claude Code, for starting and switching sessions from inside that chat, for a real chat command rather than a flag, and for a global install so they never run the package tool to launch it (t521u). [pass 1]

This phase does four things. The chat becomes a full-screen terminal interface in Claude Code's style: a transcript, a prompt box, a status line, slash commands, keyboard shortcuts and a way to interrupt. From inside that chat, and from the command line, a person can start a new session, resume or continue a past one, list sessions and pick one. The dedicated command is `agentbase chat`, and `agentbase` with no arguments opens the same chat. The CLI is installed globally, as a published package the person adds once, and also as a standalone binary with an install script, so `agentbase` runs directly. [pass 1]

The transcript keeps the layout of [P11.1](../phase-11/PHASE11_P11.1_CHAT_DISPLAY.md): a bullet for text, a tool name with a one-line summary, and a shortened result underneath. This phase adds the frame around that transcript, not a new way to print events. [pass 1]

The design makes twelve choices: the interface ([D1](#d1--a-full-screen-chat-in-claude-codes-style)), the toolkit ([D2](#d2--a-terminal-interface-library-in-the-existing-typescript-cli)), how the person launches it ([D3](#d3--bare-agentbase-and-agentbase-chat-open-the-chat)), how sessions start and switch ([D4](#d4--start-and-switch-sessions-from-inside-the-chat)), the session list ([D5](#d5--a-session-list-the-picker-can-use)), keys and the status line ([D6](#d6--keys-and-a-built-in-status-line)), interrupt ([D7](#d7--esc-cancels-the-turn-and-keeps-the-session)), the command menu ([D8](#d8--a-small-set-of-slash-commands)), a message during a turn ([D9](#d9--a-message-during-a-turn-is-still-refused)), how it is installed ([D10](#d10--a-global-package-and-a-standalone-binary)), what happens to today's entry ([D11](#d11--the-project-script-stays-for-developers)) and the build slices ([D12](#d12--build-slices)). [pass 1]

## Context and scope

The agentbase code on GitHub main (HEAD 62848fd, read 2026-12-02) already has a `chat` command. It is not a `--chat` flag. The person typically reaches it by running the project's `cli` script. The package file is marked private and has no binary entry, so a global install would not put `agentbase` on the path. The chat uses a line reader: one line is one message, Ctrl-C or Ctrl-D leaves, and the session keeps running (P4.1 D2). P11.1 already built the transcript layout and is marked implemented, and it left a status line, slash commands, multi-line input and in-place expansion out of scope. The API can create, read, message and stop a session; it cannot list sessions, and it has no call that cancels only the current turn (P1.3). [pass 1]

Claude Code's own CLI, from its public pages read the same day, starts an interactive session from a bare command. It resumes the most recent session in the current directory with a continue flag, and opens a picker or a named session with a resume flag. Inside a session, a resume command (with continue as an alias) opens the same picker, a clear command starts a new conversation, and exit leaves while a running session can keep going. Escape interrupts the current response and keeps the work so far. Ctrl-C interrupts, then clears the prompt, then exits on a second press. It ships a native installer as the recommended path, and a global package install that now drops the same native binary. [S]

In scope: the full-screen chat, launching and switching sessions, the chat command and the bare entry, slash commands and keys, the list and cancel-turn calls this needs, and the two install paths. Out of scope: code, a web or editor client, custom themes, a user-written status script, vim mode, voice input, message queueing (P1.3 Q6 stays open), changing the model from the chat (the agent pins it), and package repositories beyond a first Homebrew or WinGet formula. [pass 1]

## Goals and non-goals

**Goals**

- **G1 —** The interactive chat looks and feels like Claude Code: a prompt box, a streaming transcript, tool lines, slash commands, a status line and keyboard shortcuts. [pass 1]
- **G2 —** A person can start, list, resume and switch sessions from inside the chat, and from the command line, the way Claude Code does. [pass 1]
- **G3 —** `agentbase chat` is the chat command, and `agentbase` with no arguments opens that chat. [pass 1]
- **G4 —** After one install, the person runs `agentbase` directly, with no project script and no package runner. [pass 1]
- **G5 —** The transcript still uses the P11.1 payloads and layout, for every harness. [pass 1]

**Non-goals**

- A web or desktop app. A plugin system. User-defined slash commands or a scripted status line (Claude Code has both; they wait). Changing an agent's model or tools from the chat. Message queueing while a turn runs. Approving tool calls (P3.2 D3, P11.1). [pass 1]

## Responsibilities and dependencies

| Part | Owns and hides | Caller-visible behavior | Depends on, and why |
|------|----------------|-------------------------|---------------------|
| Command entry | Mapping no arguments, `chat`, continue and resume flags to the interface | The person types `agentbase` or `agentbase chat` and is in a chat | Existing command table |
| Terminal interface | The screen: transcript, prompt box, status line, dialogs | A full-screen chat on a terminal; a plain fallback when it is not a terminal | P11.1 renderer |
| Session switcher | New, list, resume and continue, from keys, commands and flags | A picker or a new session, without leaving the interface | Session list, P1.3 create and events |
| Session list | Who may see which rows, and the fields the picker needs | A list of the person's sessions in the current org | New list call, P9.1 D5 |
| Turn interrupt | Ending the current turn without ending the session | Escape stops the turn; the session stays idle with its events | New cancel-turn call |
| Published package | The `agentbase` command on the path after a global package install | `agentbase --version` and `agentbase chat` work | Package registry, a binary entry |
| Standalone installer | A single binary in the person's path, with no runtime from the language toolchain | The same commands, from an install script | A compile step, P4.1 Q18 |

## Decisions and rationale

### D1 — A full-screen chat in Claude Code's style

The interactive chat takes over the terminal's alternate screen, the way Claude Code's fullscreen renderer does ([fullscreen](https://code.claude.com/docs/en/fullscreen)). The screen has three parts: a scrollable transcript at the top, a prompt box at the bottom where the person types, and a status line between them or under the prompt. The transcript reuses P11.1: user lines, streamed assistant text with a bullet, tool calls with a one-line summary, shortened results, and `--full` (or a slash command) to see every line. Streaming still follows P11.1 D5 and the event stream of P4.1 D3. [pass 1]

When standard input or output is not a terminal, or the person passes a plain flag, the existing line-reader chat remains, so a pipe or a log stays readable (P11.1 D4). Screen-reader mode uses that plain path too. [pass 1]

| Option | Gains | Costs |
|--------|-------|-------|
| A. Alternate-screen interface, plain fallback (proposed) | Matches the feel the owner asked for; long sessions do not flood the scrollback | Needs a terminal toolkit and careful leave/restore of the screen |
| B. Keep the line reader and only add a prompt chrome | Smaller change | Still not a Claude Code-style chat |
| C. Full-screen only, no fallback | One path | Pipes and screen readers break |

**Recommendation: A.** Gate Q101. [pass 1]

### D2 — A terminal-interface library in the existing TypeScript CLI

The CLI is already TypeScript and Node. The public Ink project lists Claude Code among the tools built with it ([Ink](https://github.com/vadimdemedes/ink)). Claude Code's own pages today describe a classic scrolling renderer and a fullscreen alternate-screen renderer, and the installed command is a native binary that no longer starts Node ([setup](https://code.claude.com/docs/en/setup), [week 16 notes](https://code.claude.com/docs/en/whats-new/2026-w16)). Whether the current binary still contains a private Ink fork is not something those pages state (B-95). [S, G]

| Option | Gains | Costs |
|--------|-------|-------|
| A. Ink, or an equivalent React-for-the-terminal library, in the TypeScript CLI (proposed) | Fits the current language; component tests; the layout of P11.1 can live inside it | A native binary later must either bundle a runtime or port the interface |
| B. A from-scratch alternate-screen renderer | No extra library | Slow to reach a stable prompt, picker and stream |
| C. Wait for a native binary and write the interface there | One artifact | Delays the chat the owner asked for |

**Recommendation: A** for the first slices; the standalone binary of [D10](#d10--a-global-package-and-a-standalone-binary) may bundle that build or a later port. Do not vendor a private fork in v1. Gate Q102. [pass 1]

### D3 — Bare `agentbase` and `agentbase chat` open the chat

There is no `--chat` flag in the code today. The command is already `chat`, reached in practice by running the project's `cli` script and passing `chat` and a target. This phase makes that the user-facing entry, and does not add a `--chat` flag. If a script or a line of help still uses `--chat`, the CLI prints that the command is `agentbase chat` and runs it anyway for one major version, then refuses the flag. [pass 1]

| Invocation | What it does |
|------------|--------------|
| `agentbase` with no arguments | Opens the chat interface. If the person is not signed in, it runs the existing login flow first |
| `agentbase chat` | The same |
| `agentbase chat` with an agent name | Starts a new session with that agent; the first prompt in the box is the first message (P1.3 D1) |
| `agentbase chat` with a session id | Reconnects to that session and replays its history (P4.1 D3) |
| `agentbase chat` with a continue flag (short form `-c`) | Opens the most recent session the person has in the current org, if one exists; otherwise opens a new-session flow |
| `agentbase chat` with a resume flag (short form `-r`), optional id or name | Opens the session picker, or that session directly |
| `agentbase` with another existing command | Unchanged: login, apply, list, stop, and the rest of the table |

A bare word that is not a command is not treated as a prompt in v1, because agentbase sessions belong to a named agent, not to the current directory the way Claude Code's do. Gate Q103 and Q104. [pass 1]

### D4 — Start and switch sessions from inside the chat

Once the interface is open, the person does not have to leave it to change sessions. [pass 1]

- A new-session command, with an optional agent name, starts a new session. If the name is omitted and the org has one agent, that agent is used. If several exist, a picker of agents appears. The first line the person then sends is the first message. [pass 1]
- A resume command, with continue as an alias, opens a session picker, or takes an id or a name. Choosing a session leaves the previous one running, the same rule as leaving with Ctrl-C (P4.1 D2). The interface then shows that session's history and continues live. [pass 1]
- A sessions command opens the same picker without switching until the person confirms. [pass 1]
- The home view, shown when `agentbase` or `agentbase chat` is run with no target, lists recent sessions and a "new session" row as the first action, similar to Claude Code's picker ([sessions](https://code.claude.com/docs/en/sessions)). [pass 1]

Claude Code keys its "most recent" session to the current directory. Agentbase keys it to the signed-in person and the active org, because sessions are org-scoped and not tied to a folder. Gate Q105. [pass 1]

### D5 — A session list the picker can use

The API has no list of sessions (P1.3). The picker needs one. This phase proposes a list call that returns the current org's sessions the caller may see: id, agent name, status, created time, last activity, and a short title. The title is the first user message, cut to a line, and is only present for the creator; owners and admins see status and metadata but not that text, matching P9.1 D5 and Q58. The default sort is last activity, newest first, with a page size the owner can change (placeholder: 50). [pass 1]

A later name field, and a rename command, can sit on the same record. v1 uses the first-message title. Gate Q106. [pass 1]

### D6 — Keys and a built-in status line

The first set of keys follows Claude Code's interactive mode closely enough to feel familiar, and stays small ([interactive mode](https://code.claude.com/docs/en/interactive-mode)). [pass 1]

| Key | What it does |
|-----|--------------|
| Enter | Sends the prompt box, if it is not a slash command |
| Shift-Enter, or a configured alternative if the terminal does not report it | A new line in the box (B-98) |
| Up and Down, when the box is empty or at the ends of history | Walks sent prompts |
| Escape, during a turn | Cancels the turn (D7) |
| Escape, in a dialog or the picker | Closes it |
| Ctrl-C, during a turn | The same cancel; if nothing is running, the first press clears the box and the second leaves the interface, session still running |
| Ctrl-D or a quit command | Leaves the interface, session still running |
| `/` at the start of the box | Opens the command menu and filters as the person types |
| `?` or a help command | Shows keys and commands |

The status line is built in, not a user script (Claude Code's custom status line is a later idea; [status line](https://code.claude.com/docs/en/statusline)). It shows the agent name, a short session id, the session status, and the active org. It does not show cost or token counts in v1, because those are not in the event stream today. Color follows P11.1 D4. Gate Q107. [pass 1]

### D7 — Escape cancels the turn and keeps the session

Claude Code's Escape stops the current response and keeps the work so far ([interactive mode](https://code.claude.com/docs/en/interactive-mode)). Agentbase has no such call: stop ends the whole session, and a message sent during a turn is refused (P1.3). Without a cancel-turn call, Escape can only leave the interface while the remote turn keeps going, which is not what the key will feel like. [pass 1]

This phase proposes a cancel-turn call: it ends the current harness process for that session, keeps the session and every event already stored, and leaves the session idle so a new message can start a new turn. The sandbox stays, under the same rules as an ordinary turn end. If no turn is running, the call is a no-op. `/stop` still ends the session, as P4.1 D2 and P1.3 already say. [pass 1]

Until that call exists, the interface must not claim that Escape stopped the agent. It should say the turn is still running and offer to leave or to wait. Gate Q108. [pass 1]

### D8 — A small set of slash commands

A command is recognized only at the start of the box, as Claude Code documents ([commands](https://code.claude.com/docs/en/commands)). v1 ships this set: [pass 1]

| Command | What it does |
|---------|--------------|
| help | Keys and commands |
| new, optional agent name | D4 |
| resume, also continue, optional id or name | D4 |
| sessions | The picker |
| stop | Ends the current session (P4.1 D2); the interface then offers a new or resume path |
| quit, also exit | Leaves the interface; the session keeps running |
| clear | Clears the local transcript view; it does not delete server events, and a reconnect still replays them |
| status | Shows agent, session, org, status and the API address, with no secrets |
| full | Toggles the P11.1 long-result view |

Commands Claude Code has that this phase does not copy: compact and model (the agent pins the model), hooks, mcp, theme, vim, and a scripted status line. Gate Q109. [pass 1]

### D9 — A message during a turn is still refused

P1.3 rejects a message while a session is running, and Q6 is still open. The interface shows that refusal in the prompt area and keeps the text in the box so the person can send it when the session is idle. It does not queue, and it does not invent a cancel of the running turn in order to send. A later queue can reuse Claude Code's "send queued now" idea once Q6 is answered. Gate Q110. [pass 1]

### D10 — A global package and a standalone binary

P4.1 Q18 asked the owner to pick a package or a single binary. The owner now wants to run `agentbase` directly and not go through a package runner (t521u). Claude Code ships both a recommended native installer and a global package install that places the same binary ([setup](https://code.claude.com/docs/en/setup)). This phase follows that shape and answers Q18 as both. [pass 1]

The first path: publish the CLI as a public package whose name is `agentbase` (that name was not taken on the public registry when checked on 2026-12-02), with a binary entry of the same name, so a one-time global install puts `agentbase` on the path. The project's package file is private and has no binary entry today; the published artifact is the CLI, not the API or the worker, and it does not bundle provider software development kits the CLI does not call. The person does not use a privileged global install. Upgrade is a fresh global install of the same package. [S for the name check, I for the split]

The second path: a documented install script, one each for Unix shells and for Windows, that downloads a compiled single-file binary for the person's system, places it in a directory under their home that is already a common path (the same layout Claude Code uses: a local binary directory), and prints how to add that directory to the path if it is missing. The binary needs no language runtime on the machine. How it is compiled is an open choice (B-103). Auto-update is out of v1; the script or a later update command can replace the binary. Homebrew and WinGet are later slices. [pass 1]

| Option | Gains | Costs |
|--------|-------|-------|
| A. Both: a global package and a standalone binary with an install script (proposed) | The person who already has the package tool can start at once; others get a single file and no runtime | Two artifacts to build and test |
| B. Package only | Fastest | Still needs the package tool and a runtime, which the owner asked to leave behind |
| C. Binary only | One artifact | People who expect a global package install wait |

**Recommendation: A.** Gate Q111 for the pair, Q112 for the published name, and Q113 for the binary's install directory. [pass 1]

### D11 — The project script stays for developers

The project's `cli` script remains for people working in the repository. User-facing help, the README and the startup text tell a person to install once and run `agentbase`. The script is not removed. [pass 1]

### D12 — Build slices

Each slice ships alone and leaves the CLI working. [pass 1]

| Slice | Contents | Result |
|-------|----------|--------|
| 1 | A binary entry, a public CLI package, and the documented global install; the current line-reader chat still runs as `agentbase chat` | The person runs `agentbase` on their path |
| 2 | The full-screen interface with the P11.1 transcript, the prompt box, the status line, keys to leave, and help, quit and full commands; the plain fallback | The chat looks like Claude Code |
| 3 | The session list call; the home view, the picker, new and resume commands, and the continue and resume flags; bare `agentbase` opens that home view | Sessions start and switch from inside the chat |
| 4 | The cancel-turn call and Escape (and the first Ctrl-C) as interrupt | Escape stops the turn and keeps the session |
| 5 | The standalone binary and the install scripts | A person with no package tool can install |
| 6 | Multi-line input, prompt history, a rename field, and later Homebrew or WinGet | The long tail |

**Recommendation:** this order, because a global `agentbase` command is the first thing the owner cannot do today, and the interface can land on it immediately after. Gate Q114 and Q115. [pass 1]

## Invariants

- **L1 —** The transcript prints only P11.1's neutral fields and layout; it does not print raw harness lines. [pass 1]
- **L2 —** Leaving the interface does not end the session; only stop does. [pass 1]
- **L3 —** A cancel-turn keeps the session and the events already stored. [pass 1]
- **L4 —** The picker never shows another person's message text to a teammate. [pass 1]
- **L5 —** No secret, token or placeholder is written to the status line, the help text or an error. [pass 1]
- **L6 —** On a non-terminal output, the interface is the plain line-reader chat, with no alternate screen and no color unless a terminal allows it (P11.1 D4). [pass 1]

## Unresolved questions and blockers

| Id | Assumption or unknown | Source or evidence gap | Affected decision / blocked work | Resolution needed |
|----|-----------------------|------------------------|----------------------------------|-------------------|
| Q101 | A full-screen alternate-screen chat with a plain fallback (proposed); or keep the line reader with light chrome; or full-screen only | The owner asked for Claude Code's style; P11.1 left this out of scope | D1 | Owner gate: A full-screen; B chrome on the line reader; C full-screen only |
| Q102 | Ink or an equivalent TypeScript library for the first interface (proposed); or a from-scratch renderer; or wait for the native binary | Official Claude Code pages do not name Ink for the current binary (B-95) | D2 | Owner gate: A a library; B from scratch; C wait |
| Q103 | `agentbase` with no arguments, and `agentbase chat`, open the chat; a `--chat` flag is not added and is deprecated if found (proposed) | Today's code already has a `chat` command and no `--chat` flag | D3 | Owner gate: A this; B bare `agentbase` prints help only |
| Q104 | A bare word that is not a command is refused in v1 (proposed); or it is a first prompt for a default agent | Claude Code treats a bare phrase as the first prompt; agentbase sessions need an agent | D3 | Owner gate: A refuse; B treat as a prompt if a default agent exists |
| Q105 | "Most recent" is the person's latest session in the active org (proposed); or also filtered by working directory or by agent | Claude Code filters by directory; sessions here are org-scoped | D4 | Owner gate: A org; B org and agent; C something else |
| Q106 | The list call returns id, agent, status, times and a creator-only first-message title, page size 50 (proposed) | No list exists in P1.3 | D5 | Owner gate: A this; B also a rename in v1; C other fields |
| Q107 | A built-in status line with agent, short session id, status and org (proposed); or also cost later; or a user script | Claude Code's custom status line is a script; cost is not in the stream today | D6 | Owner gate: A built-in; B add cost later; C a script in v1 |
| Q108 | A cancel-turn call, and Escape uses it (proposed); or Escape only leaves; or Escape stops the session | P1.3 has no cancel-turn; stop ends the session | D7 | Owner gate: A cancel-turn; B leave; C stop the session |
| Q109 | The v1 command set in D8 (proposed); or add rename and compact now; or a smaller set | Compact needs a server-side summary that does not exist | D8 | Owner gate: A this set; B add rename; C smaller |
| Q110 | A message during a turn stays refused, and the box keeps the text (proposed); or queue, once P1.3 Q6 is answered | P1.3 Q6 is open | D9 | Owner gate: A refuse; B queue after Q6 |
| Q111 | Both a global package install and a standalone binary with an install script (proposed); or only one of them | Answers P4.1 Q18; the owner asked to run `agentbase` without a package runner | D10 | Owner gate: A both; B package only; C binary only |
| Q112 | The published package and the command are both named `agentbase` (proposed); or a scoped name | The public registry had no package of that name on 2026-12-02; that can change | D10 | Owner gate: A `agentbase`; B a scoped name |
| Q113 | The standalone binary lands in the person's local binary directory, with a printed path hint (proposed); or a fixed system directory | Claude Code uses a local binary directory and warns when it is not on the path | D10 | Owner gate: A local; B another directory |
| Q114 | Build in the order of D12, global install first (proposed); or the interface first | The owner cannot run `agentbase` today | D12 | Owner gate: A this order; B interface first; C other |
| Q115 | Multi-line input and prompt history wait until slice 6 (proposed); or they ship with the first interface | Shift-Enter support varies by terminal (B-98) | D6, D12 | Owner gate: A later; B with the first interface |
| B-95 | Whether today's Claude Code binary still uses a private Ink fork at runtime, now that the command is a native binary and no longer starts Node | Ink's README lists Claude Code; official pages describe classic and fullscreen renderers and a native binary, and do not name Ink | D2 | A statement in Anthropic's pages, or accept A without that claim |
| B-96 | The session list's exact filter, pagination and permission rules when owners and admins list an org | P9.1 D5 and Q58 decide who sees content; the list does not exist | D5, Q106 | Agree the fields against P9.1, then implement |
| B-97 | What cancel-turn does to the harness and the sandbox on each provider, and whether a partial tool call is closed cleanly | P1.3 stop ends the session; a narrower cancel was not designed | D7, Q108 | A design note per provider, then a test |
| B-98 | Whether Shift-Enter, and other chords, arrive intact in common terminals, including Windows and tmux | Claude Code documents platform differences and a fallback chord | D6, Q115 | A test matrix on the terminals the owner uses |
| B-99 | Whether the alternate screen, mouse-off, and restore-on-exit behave in those same terminals, and in screen-reader tools | Claude Code's fullscreen page lists failure cases and a classic fallback | D1 | A test, and the plain fallback must stay |
| B-100 | How a compiled single binary is produced from this TypeScript CLI, and which systems it covers | No compile step exists; Claude Code ships per-system binaries | D10, Q111 | Pick a compile tool and a matrix, then a trial build |
| B-101 | Where the package is published, who owns the registry login, and whether the name `agentbase` stays free | The name was free on 2026-12-02; publishing is an operator step | D10, Q112 | The operator's registry account and a reserved name |
| B-102 | How the published CLI package is built from this repository without bundling API, worker or provider keys | The package file today is one private project with those scripts | D10 | A package layout, then a dry-run pack |
| B-103 | Hosting for the install script and the binaries, and how they are signed or checksummed | Claude Code serves an official install script; this project has no release host | D10 | A release location and a checksum rule |
| B-104 | Whether `GET /sessions` should exist next to the other list calls, or under a narrower path, and how it pages | P1.3 listed only create, read, message, stop and events | D5 | A small API review with P1.3 |
| B-105 | What happens if the person resumes a session they may no longer message (they left the org, or only an admin can see it) | P9.1 D5 and D6 | D4 | The picker hides it, or the interface explains the refusal |
| B-106 | Whether a first global install should also migrate a config file already written by the project script | The config path is already in the user config directory (P4.1 D1) | D10, D11 | A trial on a machine that already has that file |

## Relevant cross-cutting concerns

**Usability.** The point of this phase is that a person who knows Claude Code can sit down and chat without learning a second set of habits. Where agentbase must differ (named agents, org-scoped sessions, no local transcript file), the interface says so. **Privacy.** The picker and the status line follow P9.1 D5: teammates do not see another person's prompts. **Safety.** Leave does not stop; stop is explicit; cancel-turn is narrower than stop (L2, L3). **Compatibility.** The P11.1 layout and the reconnect rule stay, so a session started in the line-reader chat can be resumed in the full-screen chat. **Distribution.** Two install paths mean two artifacts; the command name and the flags must match. **Operations.** Publishing and hosting binaries are operator steps (B-101, B-103). [pass 1]

## Changelog

| Pass | Date | Status | Ids | Change | Rejected | Picked by |
|------|------|--------|-----|--------|----------|-----------|
| 1 | 2026-12-02 | draft | G1–G5, D1–D12, L1–L6, Q101–Q115, B-95–B-106 | New phase: a Claude Code-style full-screen chat, session start and switch from inside the chat, `agentbase chat` and a bare `agentbase` entry, and a global install (package and standalone binary). Extends P4.1 and P11.1 and answers P4.1 Q18 as both; proposes a session list and a cancel-turn call without editing P1.3. Notes that today's code already has a `chat` command and no `--chat` flag | D1: keeping only the line reader. D3: adding a `--chat` flag. D7: making Escape stop the session. D9: queueing in v1. D10: package only, which still needs a package runner | owner, t521u (a CLI in Claude Code's style; start sessions from the chat; a chat command not a flag; install globally and do not run the package tool); the options and slice order in D1–D12 proposed by designer, not reviewed |
