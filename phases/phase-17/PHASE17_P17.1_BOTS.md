# P17.1 Bots: a named helper made from a name, a harness and a model, on the connections its sender already has

Status: DONE (architecture pass 4, 2026-12-08). Not reviewed. No D is BINDING. No owner questions open. Blocker B-122 open.
Depends on: [P14.1](../phase-14/PHASE14_P14.1_SESSIONS_WITHOUT_AGENTS.md) (sessions without an agent, the models table), [P15.1](../phase-15/PHASE15_P15.1_MCP_CONNECTOR_AND_SSRF_GUARD.md) and [P15.2](../phase-15/PHASE15_P15.2_CONNECTOR_GATEWAY.md) (connector gateway), P5.1 (named sandboxes), P3.2 (harness adapters); [P17.2 Memory](PHASE17_P17.2_MEMORY.md), [P17.3 Context epochs](PHASE17_P17.3_CONTEXT_EPOCHS.md).
Amends: [P1.1](../phase-1/PHASE1_P1.1_AGENT_SPEC.md) (retires the agent YAML spec), [P14.1 D7](../phase-14/PHASE14_P14.1_SESSIONS_WITHOUT_AGENTS.md#d7--automations-are-an-optional-profile) (automations removed), [P14.1 D11](../phase-14/PHASE14_P14.1_SESSIONS_WITHOUT_AGENTS.md#d11--the-sessions-model-chosen-from-a-table) (a bot fixes the harness).

## Design explained

A bot is a name, a harness (`claude-code` or `codex`) and a model of that harness. All three are required. There is no file and no instructions:

```
agentbase bot create invoices --harness claude-code --model claude-sonnet-5-5
```

The same fields go to `POST /bots`.

The person chats with the bot. Each message is a turn, as today. At turn start the worker wires in every connection the sender has at that moment: their GitHub, the org's Firecrawl key, their MCP servers ([D2](#d2--connections-are-inherited-at-turn-time)). A connection added tomorrow reaches every bot without an edit.

The bot learns what it is for from the chat. "Track my invoices and flag late ones" becomes a core note ([D6](#d6--a-bot-has-no-instructions)). Memory and context clearing belong to [P17.2](PHASE17_P17.2_MEMORY.md) and [P17.3](PHASE17_P17.3_CONTEXT_EPOCHS.md). This spec owns only what a bot is and what each turn takes from it.

## Context and scope

The owner asked (this chat, 2026-12-08) for a bot made like a Grok bot, not an automation: connections inherited from the person and the org, the existing harness kept, memory attached. Then the owner removed instructions and the YAML spec, and asked that the harness be chosen at creation.

A turn already calls `planTools` with `inherit` set and the default connector set (`src/worker/turn.ts`, `src/worker/gateway.ts`). D2 reuses that path.

## Goals and non-goals

**Goals**

- **G1 —** A person makes a bot from a name, a harness and a model. No file, no instructions.
- **G2 —** A turn uses the connections its sender has at that turn. Nothing is declared.
- **G3 —** An edit to a bot applies from the next turn of every open chat with it.

**Non-goals**

- Per-bot instructions or a system prompt the person writes.
- Shared bots. A bot belongs to its maker.
- A per-bot sandbox. A bot's chats use the session's sandbox like any chat. Named sandboxes (P5.1) are the way to keep files.
- Routines, schedules, and rooms where bots talk to each other.
- A web or phone client. The API and the CLI, as in P4.1.

## Decisions and rationale

### D1 — A bot is a row, edited in place

A bot row holds an id, the org, the maker, a name (unique per org), a harness and a model id. Edits change the row and write an `audit_log` row with the old and new values. A turn reads the row once, at turn start. A turn re-run after a crash keeps the harness it started with (P2.1 D2).

### D2 — Connections are inherited at turn time

Each turn calls `planTools` with `inherit` set, the default connector set, and the sender as the person. A bot cannot add a connection its sender lacks. The connection notice still names what was wired and what was skipped. A chat on a shared sandbox uses org connections only (P15.1 D4).

Known gap, accepted for v1: a bot cannot be kept off a connection its sender has. Inherited connections widen what a bot reaches compared with an automation that declared them. The connector gateway's per-connection access cap (GitHub read or write, P15.2) still limits what a single call can do.

### D3 — A bot belongs to its maker

Only the maker sees and edits a bot. Sharing is out of this phase. A turn still runs on its sender's connections (L1), so sharing can be added later without changing the turn path.

### D4 — A bot has one session

A bot has exactly one session. The first chat with a bot creates it, and every later chat uses it. `POST /sessions` takes `bot` in place of `agent`. If the bot already has a session, the call returns it. `agentbase chat <bot>` opens that session. There is no way to start a second one. Each turn reads the bot's row. Clearing the context window inside the session is P17.3's job, not a new session.

### D5 — Harness and model are chosen at creation

`bot create` requires a harness and a model. The model must be an enabled row of the `models` table whose harness is the bot's harness; any other is refused. A bot has no default model, so the table's single default still serves sessions with no bot (P14.1 D11). A session on a bot may change model only within the bot's harness.

Editing a bot's harness is allowed. It starts a new context epoch (P17.3 D2), so the other harness begins from the memory snapshot and the brief, never from another harness's session id.

`codex` bots are refused until B-122 lands.

### D6 — A bot has no instructions

A turn passes an empty instruction list and the default permissions (P14.1 D2). The only text agentbase adds to the system prompt is the memory snapshot (P17.2 D4). What the bot is for lives in a core note, written with `memory_update` when the person says what they want. The person can read and edit that note like any other (P17.2 G4).

### D7 — Automations and the agent YAML spec are removed

Removed: `automation apply` and `automation list`, `agent apply`, `POST /agents`, `GET /agents`, the session's `agent` field, and the spec parser and canonical hash (P1.1).

| Old field | Now |
|-----------|-----|
| `run.harness`, `run.model` | The bot row (D5) |
| `instructions`, `env` | Dropped |
| `mcp_servers`, `secrets` | The person's or org's connections (P15.1) |
| `connectors` | Inherited (D2) |
| `permissions` | The defaults (P14.1 D2) |
| `sandbox` | The session's sandbox (P14.1 D3) |

The credential scan in `src/agent-spec/secret-scan.ts` is used by P17.2 D7. It moves out of the agent-spec code before that code is removed. Named-sandbox YAML (P5.1) is not an agent spec and stays. Old automation versions stay read-only in Postgres until a migration drops them. Scripts that call the removed routes break.

## Invariants

- **L1 —** A bot's turn wires in only the connections of the person who sent that turn's message.
- **L2 —** A bot's turn runs on the bot's harness, never on a model of the other harness.

## Unresolved questions and blockers

No owner questions are open. The cuts in pass 4 were made without an owner gate; the changelog lists them.

| Id | Assumption or unknown | Source or evidence gap | Affected decision | Resolution needed |
|----|-----------------------|------------------------|-------------------|-------------------|
| B-122 | Codex turns cannot run yet | `PROXIED.codex` is null in `src/worker/turn.ts`; P14.1 D11 says Codex turns fail until a Codex model credential exists | D5 for Codex | Land the Codex credential path (P10.1 D6). Until then `--harness codex` is refused |

## Changelog

| Pass | Date | Status | Ids | Change | Rejected | Picked by |
|------|------|--------|-----|--------|----------|-----------|
| 1 | 2026-12-08 | draft | G1–G3, D1–D5, L1, Q129–Q132 | First pass | D1: store bots as `agent_versions`, so an edit makes a new hash and open chats keep the old job. D2: declare connectors at creation, which is what the owner asked to drop; snapshot connections at creation, so a new connection needs every bot edited. D5: no computer per bot, so files do not survive between chats | owner, this chat (Grok-bot style, inherited connections, existing harness, memory); D1–D5 detail proposed by designer, not reviewed |
| 2 | 2026-12-08 | draft | G1, G3, D1, D4, D6–D8, L2, Q139, B-122–B-123; Q132 retired | No instructions; the agent YAML spec and automations are removed; a bot is created by choosing a harness | D7: a short per-bot job text, which the owner dropped; memory holds it instead. D8: keep YAML as an import format, which the owner dropped with the spec. D6: derive the harness from the model id, so the person never chooses it knowingly | owner, this chat (Q132=B, no instructions, harness at creation) |
| 3 | 2026-12-08 | draft | G1, D1, D6; B-123 retired | The model is required at creation, beside the name and the harness | D6: a default model per harness, which needed a second default row in the models table (B-123) | owner, this chat (model required) |
| 4 | 2026-12-08 | draft | G1–G3, D1–D7, L1–L2; Q129–Q131 and Q139 retired; B-122 open | Roast and cut. Removed: the per-bot exclusion list (D2), the per-bot sandbox (old D5), the memory switch, the shared-bot question (Q129, D3 is personal only), the chat-reopen question (Q130; `agentbase chat <bot>` reopens the latest session), the sandbox-YAML question (Q139, a P5.1 matter, not a bot one), the responsibilities table, the cross-cutting trust and compatibility sections (folded into D2 and D7), and the pass tags in the text. Kept: the owner's asks (no instructions, no YAML, harness and model at creation, inherited connections). Changed: D5 now refuses `codex` until B-122 lands; D1 drops `memory switch` | Per-bot exclusion list: a second narrowing mechanism nobody asked for. Per-bot sandbox: a storage cost and a P5.1 dependency for files the person can keep in a named sandbox. Shared bots: a sharing model with no requester yet | designer's cut, this chat of 2026-12-08 (roast request); the owner should confirm the cuts |
| 5 | 2026-12-08 | draft | D4 | A bot has one session, created by its first chat and reused after that. The pass-4 `--new` option is removed. | `--new` and several sessions per bot: the owner's intent is one session per bot. Pass 4 had kept several, in error | owner, this chat (one session per bot) |
