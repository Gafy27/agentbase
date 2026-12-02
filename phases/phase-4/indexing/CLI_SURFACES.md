# CLI surfaces in comparable products

**Kind:** synthesis
**Source:** https://github.com/omnara-ai/omnara (README at `7b840ca`), https://github.com/cortexapps/engrams (README at `acc32cb`), https://brainbaselabs.com/blog/universal-managed-agents, https://docs.boat.dev/integrated-agents (read 2026-12-01)
**Concerns:** Phase 4 objective; the smallest CLI that lets a developer chat with an agent
**Verdict axis:** proposal
**Status:** draft

Tags: [S] stated in the cited source; [I] inference by this note.

**Question:** What commands do comparable products give a terminal user, and which does agentbase need in v1?

## Answer in plain language

Omnara's CLI launches an agent from a YAML file with a first message and then chats with it in the terminal by agent id. engrams' CLI creates a session from an image and harness with a prompt, prints its logs live, and sends further prompts to the same session, which resumes from a snapshot if it went idle. boat.dev's CLI creates a sandbox and sends a prompt that prints the agent's work until the turn ends. Brainbase has an API, not a CLI, in the post. [S]

All of them reduce to: define or pick an agent, start a conversation, see events live, send more. agentbase's `chat` covers start, stream and send in one interactive command, with `agent apply`, `agent list`, `stop` and `login` around it. [I]

## Why it matters for this project

The owner asked for the minimum: apply, list, chat, stream and stop (t477u), plus the one-time login (t483u). The comparison shows nothing else is required to use the product from a terminal. [I]

## How it works

A user applies `agent.yaml`, runs `chat support-triage`, types a request, watches tool calls stream, types a follow-up, presses Ctrl-C to leave, and later runs `chat` with the session id to come back. [I]

## Key findings and evidence

- Omnara: `omnara agents launch --file agent.yaml --name … --message …` and `omnara agents chat <agent-id>` (README quickstart). [S]
- engrams: `engrams session create --image … --harness claude --prompt …`, `engrams session logs`, `engrams session prompt` (README quick start). [S]
- boat.dev: connect a key or subscription once, then `boat new` and `boat prompt <id> "…"` (integrated agents page). [S]

## Limits and unknowns

Only READMEs and docs pages were read; no CLI was run.

## Research recommendation

**Recommendation:** adopt one interactive `chat` that covers attach, send and logs.
**Considered:** separate `send`, `logs` and `attach` commands as in engrams; cut for v1.
**Why / consequences:** fewer commands; scripted use waits for a later output mode.
**Do not copy:** nothing specific.
