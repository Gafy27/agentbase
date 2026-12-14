# P3.2 Harness adapters: Claude Code and Codex, one headless run per message

Status: draft (architecture pass 2, 2026-12-02). Not reviewed. No D is BINDING. Gates Q11–Q12 open. Blockers B-10–B-12 open. Pass 2 adds OpenComputer source evidence for Q12; D1 is unchanged pending the owner gate.
Depends on: [P1.1](../phase-1/PHASE1_P1.1_AGENT_SPEC.md), [P1.3](../phase-1/PHASE1_P1.3_SESSION_API.md), [P2.1](../phase-2/PHASE2_P2.1_TURN_WORKER.md), [P3.3](PHASE3_P3.3_CREDENTIALS.md); research [harness headless modes](indexing/HARNESS_HEADLESS.md) and [OpenComputer source notes](indexing/OPENCOMPUTER_SOURCE_NOTES.md).

## Design explained

A harness adapter does three jobs. It writes the agent spec into the files and flags that the harness reads natively. It builds the command that runs one message headless, with machine-readable output and the harness's own resume option. And it turns each output line into one of the event kinds from P1.3. [pass 1]

Each user message is one harness process. The first message starts a new harness conversation; the adapter reads the harness's session id from its output and stores it on the session. Every later message runs the harness again with that session id, so the harness reloads the conversation from its session files on disk. That is why pause, stop and worker crashes do not break a chat: nothing depends on a process staying alive between messages ([D1](#d1--one-headless-process-per-message-resumed-by-session-id)). [pass 1] A later source read of OpenComputer shows a compatible hybrid: one Agent SDK or `codex app-server` process while the session is warm, an exit after idle, and a new process that resumes the same conversation from disk. That is recorded under Q12; it is not a change of D1. [pass 2]

For example, with Claude Code the adapter writes the spec's instructions, MCP servers and permission rules into a private config directory, then runs Claude Code in print mode with streaming JSON output and partial messages. The first output event carries the session id. Text deltas become assistant message events, tool use and tool results become tool events, and the final result line ends the turn. With Codex the adapter writes a global instructions file and a config file into a private Codex home, runs the exec mode with JSON Lines output, and resumes later messages with the exec resume subcommand. [pass 1]

## Context and scope

Brainbase translates its spec into each harness's native configuration and starts the run inside the sandbox ([post](https://brainbaselabs.com/blog/universal-managed-agents)). UAP describes the same pack and unpack idea per harness ([UAP docs](https://universalagentprotocol.io/docs/)). The owner asked for Claude Code first and Codex second; both are v1 because subscription login covers both (t483u).

## Goals and non-goals

**Goals**

- **G1 —** The same spec runs on either harness, with differences limited to what a harness cannot express. [pass 1]
- **G2 —** A turn can be resumed or cancelled without the original process. [pass 1]

**Non-goals**

- Other harnesses, interactive terminal sessions, human approval of tool calls during a turn.

## Responsibilities and dependencies

| Part | Owns and hides | Caller-visible behavior | Depends on, and why |
|------|----------------|-------------------------|---------------------|
| Claude Code adapter | Config directory layout, flags, stream-json mapping | Events per P1.3; session id on the session | Claude Code headless mode |
| Codex adapter | Codex home layout, exec flags, JSONL mapping | The same | Codex exec mode |
| Spec renderer (shared) | Spec to harness files, per harness | Apply-time errors for what a harness cannot express | P1.1 |

## Decisions and rationale

### D1 — One headless process per message, resumed by session id

Claude Code resumes with its resume option and a session id; its JSON output carries the session id ([headless docs](https://code.claude.com/docs/en/headless)). Codex resumes with the exec resume subcommand and a session id, reusing the session's working directory and settings, and its JSON stream starts with a start event that carries the id ([Codex non-interactive](https://developers.openai.com/codex/noninteractive)). Codex runs keep their session files (no ephemeral flag), because resume needs them. See Q12 for the long-lived alternative. [pass 1] OpenComputer does not use `claude -p` or `codex exec` at all; it starts Claude Code through the Agent SDK `query()` call (streaming-input, partial messages, resume, permission mode) and Codex as `codex app-server` (JSON-RPC `thread/resume` or `thread/start`). Those are not flags to copy onto the official one-shot commands in this decision. [pass 2]

### D2 — Claude Code runs in normal print mode with a private config directory, not bare mode

Bare mode does not read the subscription token variable ([authentication docs](https://code.claude.com/docs/en/authentication)), so subscription login (P3.3) requires normal print mode. The adapter points Claude Code's config directory variable at a service-written directory, passes instructions as an appended system prompt, MCP servers through the MCP config option and permission rules through the settings option. The cost: normal print mode loads hooks and MCP servers from a project's own settings in the working directory without a trust prompt ([headless docs](https://code.claude.com/docs/en/headless)). The session workspace starts empty and only the agent puts files in it; a repository the agent clones can still carry such settings. This is recorded as a risk in P3.3 cross-cutting concerns. [pass 1]

### D3 — Unattended permissions

Nobody approves tool calls mid-turn in v1. Claude Code runs with permission prompts turned off, so anything that would prompt is denied and reported as a permission-denied event, with the spec's allow and deny rules on top of a baseline mode (Q11). Codex runs with full access inside the provider sandbox, which Codex documents as acceptable only in an isolated environment; the provider sandbox is that environment ([Codex non-interactive](https://developers.openai.com/codex/noninteractive)). [pass 1]

### D4 — Codex reads instructions and config from a private Codex home

The adapter sets the Codex home variable to a service-written directory holding the global instructions file, which Codex reads before project files ([AGENTS.md guide](https://developers.openai.com/codex/guides/agents-md)), and a config file with the spec's MCP servers. Codex loads project-defined configuration only for trusted projects, so a cloned repository's own Codex config does not load unless trusted ([Codex non-interactive](https://developers.openai.com/codex/noninteractive)). Spec tool allow and deny rules have no verified Codex mapping yet, so apply rejects tool rules on a Codex agent until B-11 is settled. [pass 1]

### D5 — Cancel is a terminate signal

Stopping a turn sends a terminate signal to the harness process. Claude Code then exits with code 143 and records no result for the unfinished turn ([headless docs](https://code.claude.com/docs/en/headless)). The adapter emits turn-failed with reason cancelled. Codex's behavior on the same signal is B-12. [pass 1]

### D6 — The final result line ends the turn

For Claude Code, the turn ends at the result message; the adapter looks for it by type because another message can follow a result ([headless docs](https://code.claude.com/docs/en/headless)). For Codex, the turn ends at turn-completed or turn-failed. Process exit without that line is a failed turn. [pass 1]

## Invariants

- **L1 —** The adapter never writes harness config into the agent's working directory. [pass 1]

## Unresolved questions and blockers

| Id | Assumption or unknown | Source or evidence gap | Affected decision / blocked work | Resolution needed |
|----|-----------------------|------------------------|----------------------------------|-------------------|
| Q11 | Claude Code baseline permission mode: accept-edits plus spec rules (proposed), auto (a classifier reviews actions), or deny-everything-not-allowed | Modes documented in [headless docs](https://code.claude.com/docs/en/headless) | D3 | Owner gate: A accept-edits; B auto, adds classifier latency; C strict, agents fail more often |
| Q12 | One process per message (proposed), or one long-lived process fed messages while the session is warm, then exit on idle and resume by stored id | Official docs describe a streaming JSON input format, not read in detail. OpenComputer source (`5b536c9`, [source notes](indexing/OPENCOMPUTER_SOURCE_NOTES.md)) runs one Agent SDK / `codex app-server` process per session, exits it after idle, and starts a new process that resumes from disk, which is compatible with pause if the process exits first | D1 | Owner gate: A per message, survives pause and crash without a warm process; B warm long-lived process with idle exit and resume by id, faster follow-ups; OpenComputer is evidence for B, not an owner decision |
| B-10 | Flag availability by version (permission prompts off, partial messages, manual mode default from v2.1.302) | Headless docs mention version-dependent behavior | D2, D3 | Pin versions in the base image and check each flag against them |
| B-11 | How Codex expresses tool allow and deny rules (execution policy rules) | Codex docs mention rules files; format not read | D4 | Codex rules documentation |
| B-12 | Codex exit behavior on a terminate signal, and exact JSONL item types | Event names listed, item shapes and signal handling not read | D5, D6 | Codex exec reference, or a test |

## Changelog

| Pass | Date | Status | Ids | Change | Rejected | Picked by |
|------|------|--------|-----|--------|----------|-----------|
| 1 | 2026-12-01 | draft | G1–G2, D1–D6, L1, Q11–Q12, B-10–B-12 | First pass | D2: bare mode, faster and ignores project settings, but cannot use subscription tokens. D4: write AGENTS.md into the workspace, mixes service files with the agent's work | owner, t469u (harness inside the sandbox), t483u (Claude Code and Codex both in v1 through subscription login), t484u (resume after idle); D1–D6 detail proposed by designer, not reviewed |
| 2 | 2026-12-02 | draft | Q12, D1 (note only) | Amendment: cite OpenComputer source for a warm long-lived process with idle exit and resume by id; record that OpenComputer starts Agent SDK / `codex app-server`, not `claude -p` / `codex exec`. D1's proposed choice is unchanged | Switching D1 to the OpenComputer start path without an owner answer on Q12 | designer, t492u (OpenComputer source study); not reviewed |
