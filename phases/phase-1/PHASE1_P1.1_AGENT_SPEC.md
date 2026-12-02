# P1.1 Agent spec: one YAML file, one content-addressed version

Status: draft (architecture pass 2, 2026-12-02). Not reviewed. No D is BINDING. Gates Q1–Q4 open. Blockers B-1, B-2 and B-14–B-16 open.
Depends on: [plan](../README.md); research [Brainbase and UAP](indexing/BRAINBASE_AND_UAP.md), [sandbox providers](../phase-3/indexing/SANDBOX_PROVIDERS.md).

## Design explained

A developer describes an agent in one YAML file and applies it. The file says who the agent is (a name and instructions), what runs it (the harness and the model), where it runs (an optional named sandbox, or the sandbox provider, its size and an optional image), what it may connect to (remote MCP servers), what tool calls it may make (allow and deny rules), and which credentials it needs, by name only. The file is meant to live in git, so it never holds a secret value. [pass 1]

On apply, the service validates the file, rewrites it into one canonical form, and hashes that form. The hash is the version id. Applying the same file twice returns the same version and creates nothing, so a CI job can apply every spec on every push without making duplicates ([D4](#d4--the-canonical-hash-is-the-version-id)). Applying a changed file under the same name creates the next version of that agent. A session pins the version it started with, so editing an agent never changes a chat that is already running ([D5](#d5--an-agent-is-an-org-and-a-name-versions-hang-off-it)). [pass 1]

For example, a developer writes a "support-triage" spec that runs Claude Code on a Sonnet model in an E2B sandbox with 2 vCPUs and 4 GiB, connects one remote MCP server whose header uses the `LINEAR_TOKEN` secret, and denies destructive shell commands. Apply returns version 1 and its hash. Changing one line of the instructions and applying again returns version 2. A chat started before the change keeps running on version 1. If instead the spec names an existing sandbox id, every session of that agent shares that one machine; provider and size come from the sandbox record, not from the agent ([D7](#d7--the-spec-selects-the-sandbox-a-named-id-or-provider-size-and-image)). [pass 2]

## Context and scope

Brainbase customizes agents with the open Universal Agent Protocol (UAP) and content-addresses the result, so identical specs resolve to the same agent ([Brainbase post](https://brainbaselabs.com/blog/universal-managed-agents)). UAP is one `agent.uap.yaml` document whose portable parts are instructions, MCP servers, permissions, secrets declared by name, env and more ([UAP format](https://universalagentprotocol.io/docs/format/)). UAP holds no harness, model or sandbox field; Brainbase passes those beside the spec in the API request. This unit fixes the v1 spec and its identity. Storage is P1.2.

## Goals and non-goals

**Goals**

- **G1 —** One file fully describes an agent, and is safe to commit. [pass 1]
- **G2 —** Applying is idempotent: same content, same version id. [pass 1]
- **G3 —** A running session is never changed by a later apply. [pass 1]

**Non-goals**

- Skills, slash commands, subagents, hooks, setup commands and a network allowlist. All are on the "Not in v1" list.
- Importing or exporting full UAP bundles.

## Responsibilities and dependencies

| Part | Owns and hides | Caller-visible behavior | Depends on, and why |
|------|----------------|-------------------------|---------------------|
| Spec schema | Field names, required fields, allowed values for v1 | A published schema the CLI and API both check against | Nothing |
| Canonicalizer | Key order, default filling, whitespace and number rules | Same meaning gives same bytes, so same hash | Spec schema |
| Apply service | Validation, hashing, version numbering | Returns agent name, version number and version id | P1.2 storage |

## Decisions and rationale

### D1 — The v1 spec holds seven parts

Identity (name, description), instructions, run (harness and model), sandbox (D7), remote MCP servers, tool permissions as allow and deny rules, and secrets as a list of names with what uses each. The sandbox block is either a named sandbox id, or the provider, size and optional image that start a fresh sandbox per session. Non-secret env values are allowed. The harness is Claude Code or Codex. Nothing else is accepted in v1. Fewer fields means smaller adapters in P3.1 and P3.2 and a smaller schema to keep stable. [pass 2]

### D2 — Portable parts use UAP's names; run settings sit in their own block

Instructions, MCP servers, permissions, secrets and env use UAP's field names and shapes as published on the UAP format page. Harness and model sit in a separate `run` block, mirroring how Brainbase passes them next to the UAP spec. Full UAP import stays possible later without renaming fields. The cost is following a format whose normative spec this pass could not read ([B-1](#unresolved-questions-and-blockers)). See Q1. [pass 1]

### D3 — Apply validates before it stores anything

Apply rejects a file that fails the schema, names a harness other than Claude Code or Codex, asks for a sandbox size the provider does not allow (D7), names a sandbox id that does not exist in the org, includes provider, size, image or timeout that conflict with that record, references a secret name it does not declare, or contains a value that looks like a credential (UAP's validator does the same scan). Rejection lists every error at once. Unknown fields are rejected in v1; see Q3. [pass 2]

### D4 — The canonical hash is the version id

The service turns the validated spec into canonical JSON (fixed key order, defaults filled in) and hashes it with SHA-256. The hex digest is the version id. Two files that differ only in key order or comments get the same id. [pass 1]

### D5 — An agent is an org and a name; versions hang off it

The stable handle is the agent name within an org. Each new hash under that name gets the next version number. Re-applying an older content returns that older version's id rather than creating a duplicate. A session stores the version id and never follows the name. [pass 1]

### D6 — Git is the recommended source of truth

The service keeps every version, but the docs recommend keeping spec files in git and applying them from CI. Because apply is idempotent, the CI step needs no state of its own. [pass 1]

### D7 — The spec selects the sandbox: a named id, or provider, size and image

The sandbox block may name a sandbox id that already exists in the organization (P1.2 D6, P1.3 D7). If it does, every session of this agent version runs on that one machine, each in its own working folder and harness process (P2.1, P3.1). Provider, size, image and idle timeout come from the sandbox record, not from the agent. The agent may omit those fields. If it includes any of them, each one must match the record; a conflict is rejected at apply. A missing sandbox id is rejected at apply, not created implicitly. [pass 2]

If the spec does not name a sandbox id, the current default stands: each session gets a fresh, ephemeral sandbox, and the fields below are required or defaulted as in pass 1. [pass 2]

| Field | Meaning | Allowed in v1 | Default |
|-------|---------|---------------|---------|
| Id | An existing org-scoped sandbox to share (optional) | A sandbox already created in the org (Q23) | None; each session gets a fresh sandbox |
| Provider | Which sandbox provider runs the session | E2B, Daytona or InstaBox | None; required when no id is named; ignored except for a match check when an id is named |
| CPU | Whole vCPUs | E2B: one of the sizes the service prebuilds (Q4); E2B's documented ceiling is 8 vCPUs on Hobby and "8+" on Pro. Daytona: 1 to 4. InstaBox: a size of the service's plan (Pro: 2, 4 or 8 vCPUs paired with 4, 8 or 16 GiB) | When no id is named: E2B, the base image's size; Daytona, 1; InstaBox, 4. When an id is named: the record |
| Memory | GiB of RAM | E2B: one of the prebuilt sizes; ceiling 8 GiB on Hobby and "8+" on Pro. Daytona: 1 to 8. InstaBox: the memory paired with the chosen vCPUs | When no id is named: E2B, the base image's size; Daytona, 1; InstaBox, 8. When an id is named: the record |
| Timeout | Idle grace period: minutes the sandbox stays up after every session in it is idle, before the worker pauses (E2B, InstaBox) or stops (Daytona) it (P2.1 D5) | E2B: at most 60 on Hobby and 1,440 on Pro (the continuous-runtime cap). Daytona: no documented maximum (B-15). InstaBox: its own idle pause takes 5 to 30 whole minutes on paid plans, so the service's sweeper does the pausing and the provider setting is only a safety net | When no id is named: service default (proposed 10). When an id is named: the record |
| Image | Provider image to start from instead of the service's base image | An E2B template, Daytona snapshot or InstaBox snapshot that the service's provider account can see, built on top of the base image | When no id is named: the service's prebuilt base image. When an id is named: the record |

On E2B, CPU and memory are fixed when a template is built, not when a sandbox starts, so each allowed E2B size is one prebuilt variant of the base image. On Daytona, CPU and memory are set when a sandbox is created from an image; whether they can be set when starting from a snapshot is not verified (B-14). An image is tied to one provider, so apply rejects an image without a provider when no sandbox id is named. Apply cannot see inside an image; if the harness binary is missing, the session fails at its first turn with a clear error (P3.1). Disk size is not a v1 field. On InstaBox, CPU and memory are named at create and must be one of the plan's sizes ([InstaBox API](https://api.instabox.sh/v1/openapi.json)). Sources: [E2B billing and limits](https://e2b.dev/docs/billing), [E2B persistence](https://e2b.dev/docs/sandbox/persistence), [E2B templates](https://e2b.dev/docs/template/quickstart), [Daytona sandboxes](https://www.daytona.io/docs/en/sandbox-management). [pass 2]

## Invariants

- **L1 —** No secret value is ever stored in a spec version. [pass 1]
- **L2 —** A version id, once issued, always maps to the same canonical content. [pass 1]

## Unresolved questions and blockers

| Id | Assumption or unknown | Source or evidence gap | Affected decision / blocked work | Resolution needed |
|----|-----------------------|------------------------|----------------------------------|-------------------|
| Q1 | Own minimal format with UAP field names (proposed), or accept full `agent.uap.yaml` now | UAP SPEC.md unread (B-1) | D1, D2 | Owner gate: A own minimal format, a later UAP import is a mapping; B full UAP now, costs a larger parser and adapter before v1 |
| Q2 | Keep remote MCP servers in v1 (proposed), or cut them to "Not in v1" | Claude Code accepts an MCP config file in headless mode ([headless docs](https://code.claude.com/docs/en/headless)) | D1, P3.2 | Owner gate: A keep, HTTP transport only, small adapter cost; B cut, agents only have built-in tools |
| Q3 | Reject unknown fields (proposed), or keep them as UAP does | UAP preserves unknown fields ([UAP format](https://universalagentprotocol.io/docs/format/)) | D3 | Owner gate: A reject, catches typos; B keep, closer to UAP |
| B-1 | UAP's canonical form and digest rules | `github.com/BrainbaseHQ/uap` returned 404 to the GitHub API on 2026-12-01; only the docs site was read | D2, D4 | Read `spec/SPEC.md` and its JSON Schema from a reachable copy, or the npm package `uap-protocol` |
| B-2 | How Brainbase turns a content hash into the UUID-shaped `agent_id` in its example | Post shows a UUID and says content-addressed; method not shown | D4 (only if matching Brainbase ids matters) | Brainbase API docs at docs.brainbaselabs.com/api (not read) |
| Q4 | E2B sizes: a fixed menu of prebuilt sizes (proposed: 2 vCPU and 4 GiB, 4 vCPU and 8 GiB), or any value within E2B's limits | E2B fixes CPU and memory per template build ([E2B billing](https://e2b.dev/docs/billing)) | D7, P3.1 | Owner gate: A fixed menu, one template build per size; B any value, the service builds a template on first use, so the first session waits for a build |
| B-14 | Whether Daytona accepts CPU and memory when creating from a snapshot, or only from an image | Daytona docs show custom resources only with an image source; snapshot sizes are a fixed table | D7 | Daytona API reference for snapshot-based create, or one test call |
| B-15 | Daytona's maximum auto-stop interval and wall-clock TTL | Docs describe both but state no maximum | D7 | Daytona limits page or support answer |
| B-16 | E2B's minimum CPU and memory per template, and the Pro ceiling beyond "8+" | Billing page lists only maxima and a default of 2 vCPU and 512 MiB | D7, Q4 | E2B template build reference or support answer |

## Changelog

| Pass | Date | Status | Ids | Change | Rejected | Picked by |
|------|------|--------|-----|--------|----------|-----------|
| 1 | 2026-12-01 | draft | G1–G3, D1–D7, L1–L2, Q1–Q3, Q4, B-1, B-2, B-14–B-16 | First pass | D2: invent new field names, makes later UAP import a rename. D4: random ids per apply, duplicates on CI retries. D5: sessions follow the agent name, an apply would change running chats | owner, t471u–t472u (YAML, JSONB, content hash, versions, git plus CI), t477u (minimal), t482u (spec selects provider, size and optional image), t485u (InstaBox as a provider), t484u (timeout is the idle grace period); D1–D5 detail proposed by designer, not reviewed |
| 2 | 2026-12-02 | draft | D1, D3, D7 | Amendment: a spec may name an existing sandbox id; provider, size, image and timeout then come from the sandbox record, and a conflict is rejected. No id still means a fresh sandbox per session | Implicitly creating a sandbox record from the agent, which would hide conflicts until a second agent applied | owner, t497u–t499u; designer, not reviewed |
