# Claude Code and Codex in headless mode

**Kind:** synthesis
**Source:** https://code.claude.com/docs/en/headless, https://code.claude.com/docs/en/authentication, https://developers.openai.com/codex/noninteractive, https://developers.openai.com/codex/auth, https://developers.openai.com/codex/guides/agents-md (read 2026-12-01)
**Concerns:** Phase 3 objective; harness adapters
**Verdict axis:** live
**Status:** draft

Tags: [S] stated in the cited source; [I] inference by this note.

**Question:** How does each harness run one message unattended, stream machine-readable events, resume a conversation, and read its credentials?

## Answer in plain language

Claude Code runs one message with print mode. With streaming JSON output plus the verbose and partial-messages options, it writes one JSON event per line, including text deltas, tool use and tool results, and ends each turn with a result message that carries the session id and cost. A later run continues the conversation with the resume option and that session id. It reads an Anthropic API key from its API key variable, or a one-year subscription token from the token variable that `setup-token` prints. Bare mode starts faster and skips project settings but does not read the subscription token. [S]

Codex runs one message with exec mode. With the JSON option it writes JSON Lines events such as a start event that carries the conversation id, turn started, turn completed, turn failed, item events and errors. A later run continues with the exec resume subcommand and a session id. It reads an API key from its API key variable for exec runs. A ChatGPT login is a credential file in the Codex home that Codex refreshes during use. Global instructions come from an instructions file in the Codex home. [S]

## Why it matters for this project

One process per message with resume by session id lets turns survive pause and worker crashes (P2.1). The bare-mode limit forces normal print mode when a subscription is used (P3.2 D2). [I]

## How it works

First message: the adapter runs Claude Code in print mode with streaming JSON; the first event carries the session id, which the worker stores. Second message, perhaps after a pause: the adapter runs Claude Code again with resume and that id, and Claude Code reloads the conversation from its session file. [I]

## Key findings and evidence

- Claude Code: print mode, exit code 0 on success; streaming JSON with verbose and partial messages; find the result by type because another message can follow it; system init event lists model, tools and MCP servers; resume by session id or transcript path; SIGTERM gives exit 143 and no result; permission modes and turning prompts off for unattended runs; normal print mode loads a project's hooks and MCP servers without a trust prompt (headless page). [S]
- Claude Code credentials: precedence lists the API key variable above the subscription token variable; the token from `setup-token` lasts one year and is not saved by the command; bare mode does not read it; Linux browser logins live in a credentials file under the config directory, which a config-directory variable relocates (authentication page). [S]
- Codex: exec streams progress to stderr and the final message to stdout; JSON option gives JSONL events; read-only sandbox by default, workspace-write or full access by option; full access only in an isolated environment; project config and MCP servers load only for trusted projects; resume subcommand by session id; API key variable for exec (non-interactive page). [S]
- Codex credentials: ChatGPT login cached in a plaintext credential file under the Codex home or the OS store; file, keyring, auto or ephemeral storage; refreshed automatically during use; device-code login for headless machines; copying the file to a headless machine is documented (auth page). [S]
- Codex reads the global instructions file in the Codex home first, then project files (AGENTS.md guide). [S]

## Limits and unknowns

Not read in the official-docs pass: Claude Code's streaming JSON input format; whether an API key in normal print mode needs approval; Codex rules format for tool limits; Codex signal behavior; Codex refresh-token rotation. Each is a blocker in P3.2 or P3.3. Nothing was run. OpenComputer source (later pass) does not use `claude -p` or `codex exec`; it uses the Agent SDK and `codex app-server`, then exits the process on idle and resumes by stored id, so the 'long-lived process breaks on pause' concern is weaker than this note first stated. See the source note.

## Research recommendation

**Recommendation:** adopt one headless process per message with resume; normal print mode for Claude Code; a private Codex home.
**Considered:** bare mode (loses subscription tokens); a long-lived streaming process kept alive across idle (breaks on provider pause). OpenComputer instead keeps the process only while warm, exits on idle, and resumes by id.
**Why / consequences:** resume from disk makes pause, stop and crashes safe; pin harness versions because flags change.
**Do not copy:** Codex's ephemeral option, which drops the session files resume needs.

### See also

- [OpenComputer source notes](OPENCOMPUTER_SOURCE_NOTES.md).
