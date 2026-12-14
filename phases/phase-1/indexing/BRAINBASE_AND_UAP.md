# Brainbase Universal Managed Agents and the UAP spec

**Kind:** map
**Source:** https://brainbaselabs.com/blog/universal-managed-agents (post dated 2026-08-12, read 2026-12-01); https://universalagentprotocol.io/docs/ and https://universalagentprotocol.io/docs/format/ (read 2026-12-01)
**Concerns:** Phase 1 objective; shape of the agent spec, agent identity, and Brainbase threads and events
**Verdict axis:** proposal
**Status:** draft

Tags: [S] stated in the cited source; [I] inference by this note.

**Naming:** Brainbase calls a conversation a *thread*. This project uses *session* for the same idea. This note keeps Brainbase's word when describing Brainbase, and uses *session* when describing agentbase.

**Question:** What does Brainbase's managed-agents product do, and which parts should agentbase copy?

## Answer in plain language

Brainbase runs coding harnesses as managed agents. One API request carries an agent definition and a first message. Brainbase answers at once with a thread id and status running, then starts a sandbox, translates the definition into the chosen harness's own configuration, and runs it. The caller then polls the thread, appends messages, or follows a live event stream. [S]

The agent definition uses the Universal Agent Protocol (UAP), an open YAML format for instructions, MCP servers, skills, permissions and secrets that is independent of the harness. Brainbase normalizes and hashes the definition, so the same definition always resolves to the same agent id and retries never create duplicates. [S]

A thread carries the transcript, the event log and the machine. Its status is running, success, fail, need_more_info or idle. Files move through a files API, and long-lived agents can share a mounted folder across threads. Machines are their own API objects with lifecycle, status and preview endpoints. [S]

## Why it matters for this project

The owner asked to build "something like Brainbase" from scratch (t467u–t470u). The parts that define the product are small: a control plane outside the sandbox, a harness-neutral spec, content-addressed identity, conversations with an event stream (Brainbase: threads), and harness and sandbox adapters. agentbase keeps those as sessions and drops files, machines and previews from v1 (t477u). [I]

## How it works

A caller posts a thread with harness Claude Code, a model and instructions, plus "In two sentences, what is MCP?". Brainbase returns a thread id, an agent id and status running. The control plane provisions a machine on Modal, Daytona or E2B, translates the spec into Claude Code's configuration and starts the run. A follow-up message reuses the warm sandbox. Every turn is on an SSE stream. [S]

## Key findings and evidence

- The control plane sits outside the sandbox; harness adapters cover Kafka, Claude Code, Codex, Cursor, Factory Droid, OpenCode, Qoder and Qwen Code; sandbox providers are Modal, Daytona and E2B (post, Architecture section). [S]
- "The UAP spec is normalized and content-addressed: identical specs resolve to the same agent_id" (post). The example agent_id is UUID-shaped; how the hash maps to it is not shown. [S]
- Statuses running, success, fail, need_more_info, idle; "an agent that needs a decision from you parks itself" (post). [S]
- Agent fields in the request: harness, model, instructions, entrypoint; machine fields: machine_kind, snapshot (post, Sandboxes section). [S]
- Secrets are "planted into the sandbox environment at creation"; Claude Managed Agents instead substitutes vault credentials at egress (post, comparison table). [S]
- UAP: one `agent.uap.yaml` with instructions, commands, subagents, skills, MCP servers, hooks, setup, permissions (deny over ask over allow), env, files and secrets declared by name only; canonical form makes equal documents byte-identical; unknown fields are preserved (UAP format page). [S]
- UAP has no harness, model or sandbox field; Brainbase passes those beside it (comparison of the two sources). [I]

## Limits and unknowns

The Brainbase API reference at docs.brainbaselabs.com/api was not read. UAP's normative SPEC.md is linked from the docs at `github.com/BrainbaseHQ/uap`, but the GitHub API returned 404 for that repository on 2026-12-01; the npm package `uap-protocol` (Apache-2.0) points to it. Canonical-form and digest rules are therefore unread (P1.1 B-1). Status semantics beyond the list are unread (P1.3 B-3).

## Research recommendation

**Recommendation:** adapt. Copy the control-plane shape, content-addressed versions, conversations with an SSE stream (Brainbase calls each conversation a thread; this project calls it a session), and per-harness and per-provider adapters. Use UAP's field names for the portable parts of the spec.
**Considered:** adopting full UAP now, which brings commands, subagents, hooks and skills that v1 cut.
**Why / consequences:** keeps a path to UAP import while v1 stays small; the owner replaced Brainbase's five statuses with four (t484u).
**Do not copy:** the files API, machines API, previews and shared folders in v1; secrets planted only at creation (agentbase passes them per run, P3.3).

## Technical references

### File map

#### P0 — read first

| File / source | What question it helps verify |
|---------------|-------------------------------|
| https://brainbaselabs.com/blog/universal-managed-agents | Architecture, statuses, identity, providers |
| https://universalagentprotocol.io/docs/format/ | UAP field names and secret rules |

#### P1 — implementation detail

| File / source | When to open it |
|---------------|-----------------|
| https://universalagentprotocol.io/docs/cli/ | Pack, unpack and fidelity reports per harness |
| https://www.npmjs.com/package/uap-protocol | Reachable copy of the UAP tool |

### See also

- [Open-source alternatives](OPEN_SOURCE_ALTERNATIVES.md), for how others built the same shape.
