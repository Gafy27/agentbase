# P3.1 Base image and sandbox adapters: one prebuilt image, E2B, Daytona and InstaBox

Status: draft (architecture pass 1, 2026-12-01). Not reviewed. No D is BINDING. Gate Q10 open. Blockers B-8, B-9 and B-24–B-26 open.
Depends on: [P1.1](../phase-1/PHASE1_P1.1_AGENT_SPEC.md), [P2.1](../phase-2/PHASE2_P2.1_TURN_WORKER.md); research [sandbox providers](indexing/SANDBOX_PROVIDERS.md).

## Design explained

Every sandbox starts from one base image that the service builds and owns. It already contains Claude Code, Codex, git, the GitHub CLI and common tools, at pinned versions, so a session installs nothing when it starts (owner, t480u). On E2B the image is a template; on Daytona and InstaBox it is a snapshot. The image recipe lives in this repository and each build gets a version tag, which the machine row records, so a session always knows what it ran on ([D1](#d1--one-service-owned-base-image-pinned-and-tagged)). [pass 1]

The worker never calls a provider SDK directly. It calls a sandbox adapter, which offers the few operations a turn needs: create a sandbox from an image with a size, tags and environment; start a detached command and return its process id; read a file from a byte offset; check whether a process is still alive and kill it; pause or stop; resume; destroy; and list sandboxes by tag. One adapter exists per provider. The provider is chosen per agent in the spec ([D2](#d2--the-adapter-offers-only-what-a-turn-needs)). [pass 1]

For example, an agent asks for E2B with 2 vCPUs and 4 GiB. The worker asks the E2B adapter for a sandbox from the base template variant of that size, tagged with the machine row id. The adapter disables E2B's 60-second default command timeout for the harness process, sets the sandbox lifetime, and sets auto-pause as the safety net from P2.1 D5. [pass 1]

## Context and scope

Brainbase supports Modal, Daytona and E2B, selects the provider per agent, and lets a snapshot override the base image ([post](https://brainbaselabs.com/blog/universal-managed-agents)). The owner chose E2B and Daytona for v1, each with a prebuilt image (t480u, t482u), and added InstaBox (t485u). InstaBox ([site](https://instabox.sh/), [docs](https://instabox.sh/docs/integrations/sdk-quickstart)) gives each sandbox a Firecracker microVM through a REST API and a TypeScript SDK published as `@insforge/instabox-sdk`. Modal and self-hosted providers come later.

## Goals and non-goals

**Goals**

- **G1 —** A sandbox is ready for its first turn without installing anything. [pass 1]
- **G2 —** Adding a provider means writing one adapter, with no worker change. [pass 1]

**Non-goals**

- Modal, self-hosted providers, GPU sizes, disk size, a shell or file transfer for users.

## Responsibilities and dependencies

| Part | Owns and hides | Caller-visible behavior | Depends on, and why |
|------|----------------|-------------------------|---------------------|
| Base image recipe | Tool list and pinned versions | One tag per build, per provider, per size on E2B | Provider build tools |
| E2B adapter | Templates, metadata, background commands, pause and connect | The adapter operations in D2 | E2B SDK |
| Daytona adapter | Snapshots, labels, session commands, stop and start | The same operations | Daytona SDK |
| InstaBox adapter | Snapshots, metadata, exec, suspend and resume, activity leases | The same operations | InstaBox REST API or SDK |

## Decisions and rationale

### D1 — One service-owned base image, pinned and tagged

The recipe installs the two harness CLIs, git, the GitHub CLI and a short list of common tools at fixed versions. Harness versions are pinned because headless flags change between releases (P3.2 B-10). A custom image named in a spec must be built on top of the base image; E2B supports layering one template on another ([E2B templates](https://e2b.dev/docs/template/quickstart)). The first turn checks that the harness binary exists and fails the session with a clear error if not. [pass 1]

### D2 — The adapter offers only what a turn needs

The operations are create, start detached command, read file from offset, process alive and kill, pause-or-stop, resume, destroy, and list by tag. Pause-or-stop is one operation because E2B and InstaBox pause with memory and Daytona container sandboxes only stop; the worker does not care which happened, because the harness resumes from files (P2.1 D5). A provider supplies only six calls (create, list, run a shell command, suspend, resume, destroy). Start, read from an offset, alive and kill are shell commands written once (`src/sandbox/adapter.ts`), so no provider needs its own background-process or file-read API. [pass 2]

### D3 — Sizes map to provider features differently

On E2B, CPU and memory are fixed per template build, so each allowed size is a template variant of the base image ([E2B billing](https://e2b.dev/docs/billing)). On Daytona, CPU (1 to 4) and memory (1 to 8 GiB) are set at create time ([Daytona sandboxes](https://www.daytona.io/docs/en/sandbox-management)); whether that works with a snapshot is P1.1 B-14. On InstaBox, CPU and memory are named at create from the plan's sizes; a snapshot saved with a locked size keeps its own size ([InstaBox API](https://api.instabox.sh/v1/openapi.json)). [pass 1]

### D5 — InstaBox fits the adapter, with two caveats

InstaBox covers every adapter operation: create from a template version or a snapshot, with size, metadata labels, whole-sandbox environment variables and a delete-after deadline; run a command with per-command environment variables and per-command secrets that are resolved at run time and never written into the sandbox, with output streamed as SSE; read a file from a byte range; pause (called suspend) keeping memory and processes, resume, stop, start and delete; list by metadata. Lifecycle calls take an idempotency key natively, which matches P2.1 D2. Caveat one (closed in pass 2): the 600-second command limit does not apply, because the harness is started detached by shell and each call returns at once. Caveat two: InstaBox pauses a sandbox it sees as idle, and a harness waiting on a model API can look idle; pass 2 turns auto-suspend off at create (paid plan) and leaves idle pausing to the worker's sweep, instead of an activity lease. The public API fixes the size at 4 vCPU and 8 GiB and refuses others, so the spec's size is not sent. Sources: [InstaBox API](https://api.instabox.sh/v1/openapi.json), [run commands](https://instabox.sh/docs/machines/run-commands), [auto-pause](https://instabox.sh/docs/machines/auto-pause). [pass 1]

### D4 — Lifetime settings are explicit

The E2B adapter starts the harness with the command timeout disabled, which E2B requires for a process that outlives the client, and sets the sandbox timeout and auto-pause. E2B caps continuous running time at 1 hour on Hobby and 24 hours on Pro, and pausing resets it ([E2B persistence](https://e2b.dev/docs/sandbox/persistence), [E2B billing](https://e2b.dev/docs/billing)). The Daytona adapter sets auto-stop as the safety net; Daytona's default is 15 minutes of inactivity. [pass 1]

## Invariants

- **L1 —** Every sandbox the service creates carries its machine row id as a provider tag. [pass 1]

## Unresolved questions and blockers

| Id | Assumption or unknown | Source or evidence gap | Affected decision / blocked work | Resolution needed |
|----|-----------------------|------------------------|----------------------------------|-------------------|
| Q10 | Build the E2B adapter first, then InstaBox, then Daytona within v1 (proposed), or all together | E2B's reattach, metadata listing and pause are verified; InstaBox's background jobs (B-24) and Daytona's reattach (P2.1 B-7) are not | Order of work | Owner gate: A E2B, InstaBox, Daytona; B all at once |
| B-8 | Daytona's way to set environment variables per command (offset reads no longer needed, pass 2) | Not in the pages read | P3.3 | Daytona process docs |
| B-25 | InstaBox paused-sandbox retention, resume latency and price while paused or stopped | Storage and retention page and pricing not read | P2.1 D5 | InstaBox storage, retention and pricing pages |
| B-26 | Building the base image on InstaBox as a snapshot (create from a template, install, snapshot) and whether its size is locked | The API has snapshot creation and a size-locked flag; the flow was not read in full | D1, D3 | InstaBox snapshot docs |
| B-9 | Whether E2B's auto-pause can fire while a detached command is running a turn | Docs say auto-pause triggers on timeout; the worker extends the timeout during a turn (inference) | D4 | E2B docs on timeout extension, or a test |

## Changelog

| Pass | Date | Status | Ids | Change | Rejected | Picked by |
|------|------|--------|-----|--------|----------|-----------|
| 1 | 2026-12-01 | draft | G1–G2, D1–D5, L1, Q10, B-8, B-9, B-24–B-26 | First pass | D1: install harnesses at session start, slow and version drift. D2: expose each provider's full SDK to the worker, couples the worker to one provider | owner, t474u (no self-managed VMs), t480u (one prebuilt base image), t482u (E2B or Daytona, size, optional image), t485u (add InstaBox); D2–D4 proposed by designer, not reviewed |
| 2 | 2026-12-02 | draft | D2, D5, B-8, B-24 | Implemented in `src/sandbox/` with the three SDKs and zod config. Process operations become shell over one `exec` call; B-24 closed; InstaBox lease replaced by auto-suspend off; `image/Dockerfile` added. Daytona and InstaBox sizes are not sent (P1.1 B-14; fixed size). Only the shell layer is tested, against a local shell; the three SDK drivers are typechecked but not run against live providers | Per-provider background-process and file-read code | owner request: use zod, delete code, hardcoded values and dead logic |
