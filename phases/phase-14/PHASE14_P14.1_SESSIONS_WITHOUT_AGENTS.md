# P14.1 Sessions without agents

Status: draft (architecture pass 3, 2026-12-02). Not reviewed. No D is BINDING. No open questions. No blockers for v1.
Extends: [P1.3](../phase-1/PHASE1_P1.3_SESSION_API.md) (session create), [P5.1](../phase-5/PHASE5_P5.1_SHARED_SANDBOXES.md) (named sandboxes), [P8.1](../phase-8/PHASE8_P8.1_SANDBOX_PROVIDER_CONNECTIONS.md) (which provider connection), [P9.1](../phase-9/PHASE9_P9.1_MEMBERSHIPS_USERS_ORGS_ACCOUNTS.md) (roles), [P12.1](../phase-12/PHASE12_P12.1_CONNECTOR_PROXY.md) (connections and placeholders).
Reverses (not edited there): P12.1 D13 and Q93. A listed connector no longer fails the turn when it has no connection; the list only narrows what is wired.
Research: [where a session depends on its agent](indexing/CURRENT_CODE_STATE.md).

## Design explained

A person starts a session and talks, with no agent file. They may pick a sandbox type. If they do not, the org's default provider is used, or its only provider connection. Every GitHub and Firecrawl connection that person can use is wired in. A missing one is skipped, with a notice. An existing agent can be applied as an optional profile, called an automation. [pass 2]

Each session has a model, picked from a table of Claude and Codex models. Any member of the org can change it at any time; the next message runs on the new model. [pass 3]

## Goals

- **G1 —** A session starts with no agent. [pass 2]
- **G2 —** The sandbox is optional; a default always applies, or the request says how to fix it. [pass 2]
- **G3 —** Every usable GitHub and Firecrawl connection is wired in; a missing one is skipped. [pass 2]
- **G4 —** Defaults for harness, model, instructions and permissions live in one place. [pass 2]
- **G5 —** The sandbox holds placeholders only. [pass 2]
- **G6 —** GitHub writes are blocked in this phase. [pass 2]
- **G7 —** A session has a model that any org member can change, chosen from a table of all Claude and Codex models. [pass 3]

## Decisions

### D1 — A session carries its own sandbox and needs no agent

The session stores the resolved sandbox when it is created. A later change to the org default does not move a running session. The agent on a session is optional. The turn reads the sandbox from the session. If no profile is applied, the defaults in D2 apply. [pass 2]

### D2 — Defaults live in one place

Harness is Claude Code. The model is the model table's default row (D11), not an id in code. Instructions start empty. Permissions allow the read tools and bash. GitHub access is read-only. One source holds these values. Nothing else hardcodes them. [pass 3]

### D3 — An org default provider and the resolution order

An org has one optional default provider, set by an owner or admin and written to the audit log. Setting a provider with no connection is refused. [pass 2]

At session create, the sandbox is the request (a named sandbox, or a provider and optional connection), else the org default, else the org's only provider connection. With none, the error tells the person to add a provider. With several providers and no default, the error tells them to set one. A named sandbox still works as in P5.1. The resolved provider and connection are stored on the session before it is written. [pass 2]

### D4 — Who may pick a connection

Any active member may use the org's sandbox connections. Personal tool connections stay owner-only and are never used in a shared sandbox, as in P12.1. The gateway checks that a personal connection belongs to the person whose turn is running. [pass 2]

### D5 — Every usable connection is wired and a missing one is skipped

The turn wires every GitHub and Firecrawl connection the person can use. Personal connections come first, then org ones. If a service is not enabled, or has no usable connection, it is skipped. The turn posts a notice of what was connected and what was skipped. One GitHub installation is used per turn; any other is named as skipped. [pass 2]

When a session applies an automation that lists connectors, that list only narrows the set. A listed connector with no connection is skipped. Shared sandboxes still use org connections only. [pass 2]

### D6 — Reads are allowed and writes are blocked

GitHub tokens are minted read-only, so GitHub itself refuses a push or a pull request. Firecrawl routes are reads. An approval flow is Later. [pass 2]

### D7 — Automations are an optional profile

An automation is a saved, versioned profile a session may apply: instructions, an optional model and harness, permissions, and an optional connectors list that narrows D5. The tables keep their current names. The profile no longer supplies the sandbox. Unused secret and MCP fields in a profile are ignored. [pass 2]

The CLI and docs call these automations. Starting a session with no profile is valid. An unknown name is not found. The old agent field on the API still selects the same optional profile. A profile's model is only the starting model of a session that applies it; after that the session's own model rules (D11). [pass 3]

### D8 — Migration is additive

New columns are added. The agent on a session becomes optional. Existing sessions keep their profile and get their sandbox backfilled from it. No table is renamed. [pass 2]

### D9 — API and CLI

Starting a session takes a message, an optional sandbox, and an optional automation. An owner or admin can set the org default provider. [pass 2]

The CLI starts a chat with an optional sandbox and an optional automation. The in-chat new-session command does the same and does not require an agent picker. A command shows or sets the org default. Apply and list work under the automation name; the old agent commands still work. Model choice is in D11. [pass 3]

### D10 — Build slices

1. Defaults, the model table and the session model (D11), the org default, resolve-and-freeze the sandbox, sessions with no agent, and the additive migration.
2. Automatic GitHub and Firecrawl, the skip notice, and the personal-owner check at the gateway.
3. The API and CLI in D9 and D11, including applying a profile.

Phase 15 follows this phase. [pass 2]

### D11 — The session's model, chosen from a table

**The table.** A Postgres table `models` lists every model a session may use: its id, its harness (Claude Code or Codex), a display label, whether it is enabled, and whether it is the default. Exactly one enabled row is the default, and it must be a Claude Code model (D2). Rows are seeded by the additive migration with all current Claude and Codex models. Nothing else holds a model id: the API, the CLI picker, the automation check and the default all read this table. An automation's `run.model.id` must match an enabled row. [pass 3]

**The session's model.** The session has a nullable `model` column holding a row id of the table. At create it is the request's model, else the applied automation's, else the default. It is written before the session is stored, like the sandbox in D3. An unknown or disabled id is refused. [pass 3]

**Who may change it.** Any active member of the org that owns the session may change it, at any time, with no extra role. The change is audited with the old and new id and posts a notice in the session. [pass 3]

**When it applies.** The turn reads the session's model and its harness from the table when the message starts. A running turn keeps the model it started with. The next message uses the new one. The model a turn ran with is what `model_usage` records. [pass 3]

**Changing harness.** A change inside one harness keeps the conversation, because the harness resumes by its own session id. A change to a model of the other harness is allowed; that harness starts without the earlier one's memory, the stored harness session id is used only by the harness that created it, and the notice says so. [pass 3]

**Codex.** Codex models are listed and may be selected. Until a Codex model credential exists (Later), a turn on a Codex model fails with the existing "no model credential" reason, and the session stays usable: choosing a Claude model again works on the next message. [pass 3]

**API and CLI.** `GET /models` lists the enabled rows. Session create takes an optional `model`. `PATCH` on a session takes `{ model }`. The session view shows its model. The CLI takes `--model` when starting a chat; the in-chat `/model` command shows the current model and offers the enabled rows to pick from. A command lists the table. Editing the table itself is Later; v1 changes it by migration. [pass 3]

## Security and trust

- **L1 —** The sandbox holds placeholders and gateway addresses only. [S]
- **L2 —** A personal connection is its owner's, is not used in a shared sandbox, and is checked against the person whose turn is running. [pass 2]
- **L3 —** Notices and audit lines hold names and reasons, never a secret. [pass 2]
- **L4 —** Setting the org default needs the owner or admin role and is audited. [pass 2]
- **L5 —** Changing a session's model needs only org membership, is audited, and never changes who pays: the payer is chosen for each turn as in P9.1 D3. [pass 3]

## Later

- An approval flow for writes.
- A trigger field on an automation, and anything that fires it.
- Renaming the database tables, and dropping the old agent API field.
- Routing one turn across several GitHub installations.
- Personal sandbox provider keys.
- Codex as a default harness, and Codex turns that actually run (it still has no model credential).
- An API and CLI to add, disable or re-default model rows without a migration.
- A per-message model override, and limiting who may change a session's model.

## Changelog

| Pass | Date | Status | Ids | Change | Rejected | Picked by |
|------|------|--------|-----|--------|----------|-----------|
| 1 | 2026-12-02 | draft | D1–D10, G1–G6, L1–L6, Q116–Q122, B-107–B-111 | First draft. | | owner, request of 2026-12-02 |
| 2 | 2026-12-02 | draft | D1–D10, G1–G6, L1–L4 | Rewritten short: same v1 goal, fewer requirements, a three-step build order, and a Later list. | Q116–Q122 and B-107–B-111 retired. Dropped from v1: an env-override defaults object, an unfired trigger, a parser rewrite as a required slice, a hard API rename with no alias, day-count estimates, and a long test catalog. Listed connectors stay a narrowing, not a hard requirement. | owner, t523u–t525u |
| 3 | 2026-12-02 | draft | D2, D7, D9, D10, D11, G7, L5 | Added D11: a per-session model any member can change, chosen from a Postgres `models` table of Claude and Codex models. D2's default now comes from that table. | A per-message override, a role limit on changing, and a model allow-list in code. | owner, request of 2026-12-02 |
