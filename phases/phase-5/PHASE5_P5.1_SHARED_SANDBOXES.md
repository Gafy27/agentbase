# P5.1 Shared sandboxes: org-scoped sandbox records that several agents and sessions use together

Status: draft (architecture pass 1, 2026-12-02). Not reviewed. No D is BINDING. Gates Q24–Q30 open. Blockers B-28 (narrowed here), B-29–B-32 open.
Extends: [P1.1](../phase-1/PHASE1_P1.1_AGENT_SPEC.md) D7, [P1.2](../phase-1/PHASE1_P1.2_STORAGE_AND_KEYS.md) D6, [P1.3](../phase-1/PHASE1_P1.3_SESSION_API.md) D5 and D7, [P2.1](../phase-2/PHASE2_P2.1_TURN_WORKER.md) D4 and D5, [P3.1](../phase-3/PHASE3_P3.1_SANDBOX_ADAPTERS.md) D2 and D6, [P4.1](../phase-4/PHASE4_P4.1_CLI.md) command table.
Research: [concurrent processes per provider](indexing/CONCURRENT_PROCESSES_PER_PROVIDER.md), [provider sandbox-count limits](indexing/PROVIDER_SANDBOX_COUNT_LIMITS.md). Image used by every sandbox: [P6.1](../phase-6/PHASE6_P6.1_PREDEFINED_BASE_IMAGE.md).

## Design explained

Today every chat session gets its own fresh machine. This phase adds a second way to run: a named sandbox. A developer records a sandbox once with an id they choose, a provider and a size. Any number of agents in the same organization may then name that id in their YAML, and all their sessions run on that one machine. Each session still gets its own working folder and its own harness process. The service creates the provider machine the first time a session needs it. If an agent names no sandbox id, nothing changes: each session gets a fresh, ephemeral machine that is destroyed when the session stops. [pass 1]

For example, a developer writes a small file naming the sandbox `shared-dev` on E2B with 2 vCPUs and 4 GiB, and runs `sandbox apply`. The service stores a record and starts nothing. Two agents, `triage` and `reviewer`, each name `shared-dev` in their sandbox block. The first chat with `triage` creates the E2B machine. A chat with `reviewer` a minute later finds it running and starts a second harness process in a second folder. When both chats are idle past the grace period, the worker pauses the one machine. A new message to either chat resumes it. `sandbox delete shared-dev` is refused while either session is running or idle. [pass 1]

The design trades isolation for cost and speed. Sessions on one machine see each other's files and processes and share one CPU and memory budget ([D4](#d4--each-session-gets-its-own-folder-and-process-and-nothing-more)). Credentials stay per session, because each harness holds only a placeholder and the model proxy binds the real secret ([P3.3](../phase-3/PHASE3_P3.3_CREDENTIALS.md)). Provider and size come from the record, so two agents can never disagree about the shape of one machine ([D2](#d2--an-agent-may-name-a-sandbox-id-and-the-record-decides-the-shape)). Idle pausing becomes a property of the sandbox, not of a session ([D5](#d5--idle-tracking-is-per-sandbox)). [pass 1]

## Context and scope

The owner approved shared sandboxes on 2026-12-02. Passes of [P1.1](../phase-1/PHASE1_P1.1_AGENT_SPEC.md), [P1.2](../phase-1/PHASE1_P1.2_STORAGE_AND_KEYS.md), [P1.3](../phase-1/PHASE1_P1.3_SESSION_API.md), [P2.1](../phase-2/PHASE2_P2.1_TURN_WORKER.md), [P3.1](../phase-3/PHASE3_P3.1_SANDBOX_ADAPTERS.md) and [P4.1](../phase-4/PHASE4_P4.1_CLI.md) already carry parts of this text (design commit 8279fcd). Pass 2 of P3.1 (commit 88a8070) added that a provider supplies only six calls and that process control is shell, which is what lets several sessions share one instance. This phase restates that content in one place and extends it. It edits none of those files. [pass 1]

Facts that shape the design: InstaBox lets a free organization hold one sandbox in any state, so one machine per session cannot work there; E2B Hobby allows 10 concurrent sandboxes ([limits note](indexing/PROVIDER_SANDBOX_COUNT_LIMITS.md)). Each provider documents several background commands or jobs in one machine ([processes note](indexing/CONCURRENT_PROCESSES_PER_PROVIDER.md)). Nothing here was run against a live provider. [pass 1]

## Goals and non-goals

**Goals**

- **G1 —** Several agents and sessions of one organization run in one machine, each with its own folder and process. [pass 1]
- **G2 —** A client can create, list and delete a named sandbox with three CLI commands and four API routes. [pass 1]
- **G3 —** The machine pauses only when no session in it is active. [pass 1]

**Non-goals**

- Isolation between sessions beyond folder and process. A sandbox shared across organizations. A shell into the machine. Files shared between different sandboxes. Changing a record after it is created (Q27). A per-session CPU or memory limit.

## Responsibilities and dependencies

| Part | Owns and hides | Caller-visible behavior | Depends on, and why |
|------|----------------|-------------------------|---------------------|
| Sandbox record | Id, provider, size, image, timeout, instance id, state, tag of the image used | Created and deleted through the API; shape never changes | Org scoping from [P1.2](../phase-1/PHASE1_P1.2_STORAGE_AND_KEYS.md) |
| Apply check | Whether a named id exists and whether the agent's fields match the record | An agent file that conflicts is refused with every error listed | [P1.1](../phase-1/PHASE1_P1.1_AGENT_SPEC.md) D3 |
| Sandbox API | Create, list, read and delete rules | Four routes, org-scoped | [P1.3](../phase-1/PHASE1_P1.3_SESSION_API.md) auth |
| Worker | First-use creation, per-sandbox idle deadline, session folders | A session starts on a ready machine, resumed if paused | [P2.1](../phase-2/PHASE2_P2.1_TURN_WORKER.md) leases |
| Adapter | Provider calls and shell process control | The same operations for one session or many | [P3.1](../phase-3/PHASE3_P3.1_SANDBOX_ADAPTERS.md) |
| CLI | File reading and one-line output | `sandbox apply`, `sandbox list`, `sandbox delete` | The API |

## Decisions and rationale

### D1 — A sandbox is an org-scoped record with a user-chosen id

A named sandbox is a row in the organization's sandboxes table. It holds a public id that the user picks, a provider, CPU, memory, an optional image and an optional idle timeout. The id is unique among the organization's live records, one to 63 characters, lowercase letters, digits and dashes, starting with a letter. The row also keeps its own internal id, the provider's instance id, a state and the image tag used at creation. Provider, size, image and timeout are fixed when the record is created. The provider tag on the instance carries the internal row id, so the public id never reaches a provider or a shell. A generated id instead of a chosen one is Q23 in [P1.3](../phase-1/PHASE1_P1.3_SESSION_API.md); under that option the character rule goes away. [pass 1]

### D2 — An agent may name a sandbox id, and the record decides the shape

The sandbox block of an agent spec gains one optional field, the id. When it is set, the record supplies provider, size, image and timeout. The agent may repeat those fields; each must equal the record, or apply is refused. An id with no record is refused at apply and is never created implicitly. When the id is absent, the block is required and defaulted as in [P1.1](../phase-1/PHASE1_P1.1_AGENT_SPEC.md) D7, and each session gets an ephemeral sandbox. The agent version stores only the id string, so a record deleted later fails the next session create with a clear error. [pass 1]

### D3 — The provider machine is created on first use

A record starts with no instance. The first session that needs a machine writes the row state `creating`, creates the instance with the row id as its provider tag, records the provider's instance id, and sets the state `running`. A second session that arrives meanwhile waits on the row and does not create another instance. A crash between the provider call and recording the id is repaired by adopting the tagged instance, as in [P2.1](../phase-2/PHASE2_P2.1_TURN_WORKER.md) D4. Later sessions skip creation and resume the machine if it is paused. The image comes from the record, or from the service's base image when the record names none ([P6.1](../phase-6/PHASE6_P6.1_PREDEFINED_BASE_IMAGE.md)). [pass 1]

### D4 — Each session gets its own folder and process, and nothing more

A session runs in a folder named for its session id under one common workspace root. Its harness process is detached, writes a log named for the message, and is its own process group, so a kill reaches only that session and its children. The harness keeps its conversation files inside the session's folder, so two sessions never share a conversation store. Nothing else is isolated in v1. Every session in the sandbox shares the filesystem, the process table, the CPU and memory, the network and the installed tools, and a harness with full access can read a sibling's folder or kill a sibling's process. Only agents in one organization share a sandbox, and the record is org-scoped; whether every agent may use a given record is Q25. [pass 1]

| Shared by all sessions in the sandbox | Per session |
|---------------------------------------|-------------|
| Filesystem, process table, CPU and memory, network, image and tools | Working folder, harness process and log, conversation files |
| Idle deadline and pause state | Credentials (placeholder only; the proxy holds the secret) |

### D5 — Idle tracking is per sandbox

The idle deadline lives on the sandbox row. When a turn ends, the deadline becomes now plus the record's timeout, or the agent's timeout for an ephemeral sandbox. The sweeper pauses an E2B or InstaBox instance, or stops a Daytona instance, only when the deadline has passed and no session in the sandbox has a running or pending turn. It marks the row paused before the provider call, so a message that arrives meanwhile resumes the machine instead of racing the pause. The provider's own idle feature stays a later safety net, and the worker extends it while any session in the sandbox is in a turn. On InstaBox the provider cannot tell which of several sessions is quiet, so the sweeper stays the authority and InstaBox's own idle suspend is turned off where the plan allows it (B-32). If the provider reports the instance gone, every remaining session in the sandbox becomes failed. [pass 1]

### D6 — Stop ends a session; the machine goes away only by rule

Stopping a session cancels its turn, kills that session's process group and moves it to stopped. It never kills the machine while another session is running or idle. An ephemeral sandbox has one session, so it is destroyed when that session stops or fails. A named sandbox is destroyed only by an explicit delete, so its files outlast its sessions. Destroying it when the last session ends is Q22 in [P1.3](../phase-1/PHASE1_P1.3_SESSION_API.md); this phase follows that question's proposed default. The reconciler destroys an instance whose row is gone, deleted or ephemeral and finished. It never destroys one because a single session of several ended. Whether delete removes the row or keeps it as deleted for history is Q30. [pass 1]

### D7 — Four routes, one idempotent create, a refused delete

| Route | Does | Success | Refused |
|-------|------|---------|---------|
| `POST /sandboxes` | Records a sandbox from id, provider, CPU, memory, optional image and timeout; starts nothing | 201 new; 200 when the id exists with identical fields | 409 when the id exists with different fields; 422 for a provider, size or image that the checks of [P1.1](../phase-1/PHASE1_P1.1_AGENT_SPEC.md) D7 refuse |
| `GET /sandboxes` | Lists the organization's named records with state and the number of running or idle sessions | 200 | |
| `GET /sandboxes/:id` | Reads one record | 200 | 404 when missing or another organization's |
| `DELETE /sandboxes/:id` | Destroys the instance if one exists and deletes the record | 204 | 409 while any session is running or idle; 404 |

Session create and read also return the sandbox id in use. Every route is scoped to the caller's organization and uses the authentication of [P1.4](../phase-1/PHASE1_P1.4_USERS_AND_AUTH.md). A repeated create with the same fields is not an error, which matches agent apply. [pass 1]

### D8 — Three CLI commands over a small apply file

`sandbox apply` reads a short YAML file with the field names of the agent's sandbox block (id, provider, cpu, memory in GiB, timeout in minutes, image) and calls the create route. It prints the id, provider and state. `sandbox list` prints one line per record with the state and active session count. `sandbox delete` takes the id and prints a confirmation or the server's refusal. The CLI checks only the shape; the server owns provider and size rules. Ctrl-C and `stop` keep their meaning from [P4.1](../phase-4/PHASE4_P4.1_CLI.md) D2. [pass 1]

## Invariants

- **L1 —** A sandbox record never changes provider, size, image or timeout after it is created. [pass 1]
- **L2 —** A provider instance is destroyed only by explicit delete, by the end of its only session when ephemeral, or because the provider lost it. [pass 1]
- **L3 —** No session reaches a credential through the machine: no secret value is written into the sandbox, its record or its image. [pass 1]

## Unresolved questions and blockers

| Id | Assumption or unknown | Source or evidence gap | Affected decision / blocked work | Resolution needed |
|----|-----------------------|------------------------|----------------------------------|-------------------|
| Q22 | Follow P1.3's proposed default: keep a named sandbox until explicit delete | Owned by P1.3; this phase does not renumber it | D6 | Owner gate in P1.3: A keep until delete; B destroy when no session remains |
| Q23 | Follow P1.3's proposed default: a user-chosen id | Owned by P1.3 | D1 | Owner gate in P1.3: A chosen; B generated |
| Q24 | Leave the shared-sandbox clauses already in P1.1–P4.1 as they are and treat this phase as the standalone statement (proposed), or later replace them with links here | The same rules now sit in seven places | All | Owner gate: A leave; B consolidate in a later pass |
| Q25 | Any agent in the organization may name any of its sandboxes (proposed), or the record lists the agents allowed | A shared machine lets sessions read each other's files, so a record could limit who joins | D2, D4 | Owner gate: A any agent; B allow-list on the record, one more field |
| Q26 | No cap on sessions per sandbox in v1 (proposed), or a cap set on the record | CPU contention is accepted; footprint per harness is unmeasured (B-29) | D4, D5 | Owner gate: A no cap; B cap, decided after B-29 |
| Q27 | A record is immutable; a different `sandbox apply` is refused (proposed), or a change is allowed when no session is active | Immutability keeps D2 simple; a change would destroy files on the next start | D1, D7 | Owner gate: A immutable, delete and apply again; B change when idle |
| Q28 | A session's folder stays after it stops (proposed), is deleted at stop, or is deleted after a retention period | Keeping files serves Q22's default but fills the disk of a long-lived machine | D4, D6 | Owner gate: A keep; B delete at stop; C retention period |
| Q29 | `sandbox apply` refuses a size the provider cannot set (proposed), or accepts it and ignores it | The adapter does not send size on Daytona and InstaBox today (P3.1 pass 2) | D1, D7 | Owner gate: A refuse; B accept and ignore |
| Q30 | Delete removes the row (as P1.3 D7 says), or keeps it marked deleted so old sessions keep a valid reference (proposed) | Stopped sessions still point at the sandbox row | D6, D7 | Owner gate: A remove; B keep marked deleted |
| B-28 | Whether each provider allows several detached processes with distinct folders in one instance | Narrowed: all three document several background commands or jobs and a working-directory option; no live run (processes note) | D3, D4 | Replaced by B-29 and B-30 for what remains |
| B-29 | How many Claude Code and Codex processes fit at the sizes P1.1 D7 allows | Memory and CPU per harness unmeasured | D4, Q26 | A measurement on one provider |
| B-30 | Whether a shell-detached process survives the end of its exec call, and a pause and resume, on each provider | Source reading and docs only (processes note) | D3, D5 | A live check per provider |
| B-31 | Daytona's limits on sandbox count and concurrent sandboxes per plan | Not read; InstaBox free allows one sandbox and E2B Hobby ten (limits note) | Context, D3 | Daytona limits pages |
| B-32 | Which InstaBox settings the service's plan allows: a chosen size, and turning off its idle suspend | The API gives a new sandbox 4 vCPUs and 8 GiB unless the size names one of the plan's sizes. The OpenAPI says a free sandbox has a fixed size and a fixed auto-suspend of 1800 seconds, and other values get `403 spec_not_allowed`. The adapter code (HEAD fe26280) says the same, while P3.1 pass 2 says auto-suspend is off. A suspend keeps memory and processes, so an early one pauses a running turn without killing it | D1, D5, Q29 | The plan's allowed specs and one create test on the plan in use |

## Relevant cross-cutting concerns

**Trust boundary.** A shared machine puts sessions of one organization in one trust zone. A secret that a session's code writes to disk is readable by its siblings. The design keeps provider keys out of the machine (L3) and does not promise more. **Failure.** One lost instance fails all its sessions at once, which is the cost of sharing ([P2.1](../phase-2/PHASE2_P2.1_TURN_WORKER.md) D5). **Cost.** Fewer instances mean fewer provider seats, which matters on plans with a low sandbox count. [pass 1]

## Changelog

| Pass | Date | Status | Ids | Change | Rejected | Picked by |
|------|------|--------|-----|--------|----------|-----------|
| 1 | 2026-12-02 | draft | G1–G3, D1–D8, L1–L3, Q24–Q30, B-29–B-32; narrows B-28 | New standalone phase for shared sandboxes; restates the content of design commit 8279fcd and P3.1 pass 2 (commit 88a8070) and extends P1.1, P1.2, P1.3, P2.1, P3.1, P4.1 without editing them | D1: a generated id only, harder to write in YAML. D2: creating the record implicitly from the agent, so two agents could disagree on shape. D4: a separate user or filesystem per session, a larger build than v1 needs. D5: leave idle tracking per session, which could pause a machine under a running sibling. D6: destroy the machine whenever one session stops, which kills siblings | owner, approved shared sandboxes 2026-12-02 and asked for this phase (NAV-11); D1 character rule, D7 status codes and D8 file shape proposed by designer, not reviewed |
