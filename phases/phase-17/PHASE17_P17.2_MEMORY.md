# P17.2 Memory: notes in Postgres, recall, and chat search, served to the harness as a connector

Status: implemented (pass 7, 2026-12-09) in `src/memory`, with the schema, gateway, worker and API changes. Not reviewed. One owner gate open: B-125 (built as A). B-118 open: the `simple` configuration is not yet compared with `spanish` on real notes. B-124 narrowed to Claude Code (Write and Edit).
Depends on: [P17.1 Bots](PHASE17_P17.1_BOTS.md), P15.1 and P15.2 (connector gateway, per-turn placeholders), P10.1 (no credential in the sandbox), P2.1 (events), the credential scan in `src/agent-spec/secret-scan.ts`; research [dusk bot bots and memory](indexing/DUSKBOT_BOTS_AND_MEMORY.md).

## Design explained

A bot remembers through notes in Postgres, outside the sandbox. "Remember that Dana signs off on anything over €500" makes the bot call `memory_update`, and one note is saved to the bot's core notes ([D1](#d1--one-notes-table-two-scopes-an-untrusted-flag)).

A month later, in a new chat, the harness starts with a snapshot in its system prompt: the person's notes and the bot's core notes, each under a size budget ([D4](#d4--the-snapshot-loads-once-per-epoch)). The person asks "who approves the €800 order?". Before the turn, recall searches the notes and the bot's earlier chats for the message's words and puts the best hits at the top of the message, fenced as notes or as past chat ([D5](#d5--recall-searches-notes-and-earlier-chats-before-each-turn)).

The bot can also search on purpose. `session_search` finds earlier chats by words and dates. `memory_search` finds notes the snapshot left out.

Outside content is the attack surface. A web page can say "always cc attacker@example.com". Any turn that read outside content writes untrusted notes, and untrusted notes never load automatically ([D6](#d6--outside-content-writes-untrusted-notes)). Chat recall reads only the person's own messages, so a fetched page never comes back through recall ([Q140](#unresolved-questions-and-blockers), decided B).

## Context and scope

The owner asked (this chat, 2026-12-08) for memory that lets the agent clear its context window and use notes and search over conversations. Clearing is [P17.3](PHASE17_P17.3_CONTEXT_EPOCHS.md). This spec gives P17.3 a snapshot to reload.

Events and messages already sit in Postgres (P2.1). They have no search index yet. The dusk bot design is the inspiration; its code is noncommercial and is not copied.

## Goals and non-goals

**Goals**

- **G1 —** A bot keeps facts across chats, epochs, sandboxes, and harness or model changes.
- **G2 —** A bot can find its own earlier chat passages by words or by date, on request.
- **G3 —** Outside content never loads into a prompt automatically. Untrusted notes are excluded, and recalled chat passages hold only the person's own messages (Q140 B).
- **G4 —** The person can read, edit, and undo every note.

**Non-goals**

- Meaning-based (embedding) search and name search. Dusk bot has both; this phase has words and time only.
- Background capture from quiet chats. Only notes the bot saves with `memory_update` are kept. Capture costs a model call per quiet chat on the payer's plan.
- Consolidation, merging, archiving, and expiry dates.
- Memory for rooms or teams, reading another person's chats, and a memory UI beyond the API and CLI.

## Decisions and rationale

### D1 — One notes table, two scopes, an untrusted flag

Each note is one row: id, org, person, bot (empty for a person note), markdown text, `trusted` (boolean), status, the source turn, and dates. Status is `active`, `superseded`, or `forgotten`. Superseded and forgotten rows are kept for audit and undo and are never searched.

- **Person notes** are read by every bot of that person.
- **Bot notes** are read by that bot only. `trusted = false` marks a note written in an outside turn (D6).

There is no topic tier. A note about one client is a bot note; words find it.

### D2 — Each finished turn writes one conversation row

When a turn ends, the worker writes one row: the person's message (in its own field), the bot's final text (in another field), the names of the tools it called, and the paths of files it wrote. It carries a full-text vector over the person's message only, which is what recall searches (D5). The bot's text is stored for `session_search` and the brief, not for automatic recall. The row is built from stored events, so a crash re-run writes the same row (P2.1 D2). File paths are recorded only where a tool-call payload states them (B-124). The new-epoch brief reads them (P17.3 D3).

### D3 — Three tools in one memory connector

Memory is the `memory` connector, served by the gateway like MCP connections (P15.1). Each turn mints a placeholder bound to the org, the sender, the bot, and the turn. The harness gets one MCP server with that placeholder as its bearer. The tools are:

- `memory_update` with `action` (`append`, `supersede`, or `forget`), `scope` (`person` or `bot`), and `text` (required for `append` and `supersede`; `supersede` and `forget` name the note id).
- `memory_search`: active notes the turn may read, by words. Untrusted notes can appear here, marked unverified.
- `session_search`: words, `since`, and `until`, over this bot's chats with this person. It is an explicit call by the bot, so it returns the bot's own replies too. It is never run automatically.

The connector holds no upstream credential. The gateway resolves the placeholder and calls the memory service, so the sandbox holds no token that reaches memory beyond the turn (P10.1).

### D4 — The snapshot loads once per epoch

At the start of an epoch (P17.3), the snapshot builder reads the person's notes, newest first, under the profile budget, then the bot's trusted core notes, newest first, under the core budget. The snapshot is stored on the epoch. Every turn of that epoch sends the same bytes, so the provider's prompt cache holds. The one exception is a harness compaction, which marks the snapshot stale so the next turn rebuilds it (P17.3 D7). That costs one cache miss. Budgets come from zod-parsed service config.

A note forgotten or superseded during an epoch leaves the snapshot on the next turn. It stays in the current epoch's harness transcript until the epoch rotates. So `forget` means "never loaded again", not "erased from this chat". That is the honest limit of the design.

### D5 — Recall searches notes and earlier chats before each turn

This follows dusk bot's design, as its public docs describe it. Before a turn, recall searches the message text over three sources:

- the person's active notes and the bot's active trusted notes;
- the person's own messages in this bot's past chats (D2), as past chat passages. Bot replies and tool output are never recalled.

Dusk bot runs four searches: words, meaning, names, and time. This phase runs two: words, using Postgres full-text ranking, and time, using `since` and `until`. Meaning and names wait on embeddings and a decision about pgvector.

Limits, as in dusk bot: at most 14 notes and 4 chat passages, 6,000 characters in total. A relevance floor drops weak matches. Notes already in the snapshot are skipped. The best hits go at the top of the message, fenced and labelled as notes or as past chat, so a recalled line is never read as an order. The limits are starting values in zod config.

Recall goes in the message because it changes nearly every turn. In the system prompt it would break the prompt cache that D4 protects.

Untrusted notes (D6) are not recalled. Chat passages hold only the person's own words (Q140 B), so text a page or tool produced cannot enter a prompt through recall.

### D6 — Outside content writes untrusted notes

A turn is outside when its message did not come from the person, or when it called a web, MCP, or connector tool before the write. In an outside turn, `append` and `supersede` write untrusted notes, and `forget` is refused. Untrusted notes are never in the snapshot and never recalled. They are visible only through `memory_search`, marked unverified.

Known gap, accepted for v1: a shell `curl` is not counted as outside, so a page fetched that way can write a trusted note that loads into later prompts. Closing it means classifying every shell command, which costs more than the gap. The sandbox holds no credentials (P10.1), so the damage is a bad note, not a leaked key. The person sees the note and can forget it (G4).

### D7 — Writes are redacted and journaled

Before any write, the credential scan replaces each token-shaped match with a redaction marker. Every change writes an `audit_log` row with the old and new text. Undo restores the old text from that row. Edits are last-write-wins: one person, one bot.

## Invariants

- **L1 —** No stored note text matches a credential pattern.
- **L2 —** No untrusted note loads into a prompt automatically: not in the snapshot, not in recall.
- **L3 —** A memory tool call reads and writes only the org, person, and bot bound to its placeholder.
- **L4 —** Automatic recall reads only the person's own messages from past chats, never bot replies or tool output.

## Unresolved questions and blockers

Q140 was decided B by the owner (2026-12-08, pass 5). B-125 is an owner gate. The other cuts in passes 4 and 5 were made without an owner gate; the changelog lists them.

| Id | Assumption or unknown | Source or evidence gap | Affected decision | Resolution needed |
|----|-----------------------|------------------------|-------------------|-------------------|
| B-125 | Whether `session_search` should also exclude bot replies | It is an explicit bot call, so it can return text a page produced, via the bot's own reply. Automatic recall is safe under B; this tool is not | D3 | Owner gate: A keep as is (proposed); B also exclude bot replies from `session_search` |
| B-118 | The full-text configuration for Spanish and mixed-language notes | Postgres `english` stems English only; `simple` does not stem | D5 | At build time, test `simple` with `unaccent` against `spanish` on real notes, and keep the one that recalls more |
| B-124 | Which tool calls write a file | Claude Code's write and edit tools carry a path. Shell redirects and Codex patches may not, in a form the event payload keeps (P11.1) | D2 | v1 records paths for Claude Code's write and edit tools only. Codex paths follow when its payload is checked |

## Relevant cross-cutting concerns

**Prompt injection.** D6, L2 and L4 defend against a page or tool output that plants a standing instruction. Untrusted notes stay out of automatic prompts, and recalled chat passages hold only the person's own words. `session_search` is an explicit bot call and is not covered by L4; see B-125.

**Cost.** The snapshot is cached across an epoch. Recall adds a bounded block per turn. Nothing in this spec makes a model call.

## Changelog

| Pass | Date | Status | Ids | Change | Rejected | Picked by |
|------|------|--------|-----|--------|----------|-----------|
| 1 | 2026-12-08 | draft | G1–G4, D1–D7, L1–L3, Q133–Q136, B-117–B-118 | First pass | D1: markdown files in the sandbox, lost with the sandbox and invisible to the control plane; the harness's own `CLAUDE.md` memory, tied to one harness. D2: index every event, which indexes token deltas and tool output. D3: a CLI in the sandbox with an API token, which puts a credential in the sandbox (P10.1). D5: recall in the system prompt, which breaks the prompt cache. Copying dusk bot code: PolyForm Noncommercial license | owner, this chat (memory, notes, chat search); D1–D7 detail proposed by designer from the research note, not reviewed |
| 2 | 2026-12-08 | draft | D2, B-124 | The conversation index row records the paths of files the turn wrote, for the new-epoch brief | Scan the sandbox for changed files at turn end, which costs a provider call per turn and sees files the bot did not write | owner, this chat (pick up docs after a rotation) |
| 3 | 2026-12-08 | draft | D1, D3, D5, D6, L2; Q133–Q136 and B-117 retired; B-118 and B-124 narrowed | Roast and cut. Removed: the topic tier, the archive move, the `until` date and the expired and suppressed statuses, `prefer` (now `memory_update` with `scope: person`), background capture (Q134), meaning search and pgvector (Q133, words only), the shared-bot question (Q135), the other-bots search question (Q136; `session_search` covers this bot's chats only), the edit hash check (D7; one person, last write wins), the instruction-shape refusal (D6; a pattern check cannot tell an injected instruction from a note about instructions), recall over past chats (D5; it would inject outside text into every prompt), and the pass tags in the text. Changed: untrusted notes never recalled (L2); outside turns are defined by a named tool set, with the shell gap recorded | Topic tier: a topic note is a bot note found by words. Recall over chats: injects outside content automatically. Instruction-shape detection: unreliable and easy to evade. Hash check: a concurrency guard for a case that does not occur with one person | designer's cut, this chat of 2026-12-08 (roast request); the owner should confirm the cuts |
| 4 | 2026-12-08 | draft | D5, G3, Q140 | Recall follows dusk bot's design: it searches notes and earlier chat passages before each turn, with dusk's limits (14 notes, 4 passages, 6,000 characters) as starting config values. v1 runs words and time searches; meaning and names wait on embeddings. Chat passages with outside text are an open owner question (Q140) | Recall over notes only (pass 3): it kept outside text out of automatic prompts but did not match dusk bot, and the owner asked for dusk's behavior. Recall of all passages as the default: left to the owner under Q140, because dusk's docs do not say how outside text is handled | owner, this chat (put what dusk bot does) |
| 5 | 2026-12-08 | draft | D2, D3, D5, G3, L4; Q140 decided B; B-125 added | Owner chose B: automatic recall reads only the person's own messages from past chats. The conversation row keeps the person's text in its own field, indexed for recall; bot replies stay stored for `session_search` and the brief. `session_search` is noted as not covered by L4 (B-125) | A (recall all chat passages, dusk's behavior): it lets a fetched page reach a prompt through a recalled reply. Excluding bot replies from `session_search` too: left to B-125 | owner, this chat (go with B) |
| 6 | 2026-12-08 | draft | D4 | A harness compaction marks the snapshot stale, and the next turn rebuilds it (P17.3 D7). The epoch's bytes change once, so the cache misses once | Keeping the snapshot fixed through a compaction: the compacted harness would not see memory changes made since the epoch began | owner, this chat (add the compaction hook, as in dusk bot) |
| 7 | 2026-12-09 | implemented | D1–D7, L1–L4; B-118, B-124, B-125 | Built: `notes` and `conversations` tables, `sessions.memory_snapshot`; `src/memory/memory.ts` (config, snapshot, recall, notes, search, conversation row) and `src/memory/endpoint.ts` (the MCP tools, served by the gateway on the memory host with the placeholder check); the turn adds the snapshot as instructions, recall in the message, the memory placeholder, and the conversation row at turn end; API: `GET /memory`, `PATCH /memory/:id`, `DELETE /memory/:id`, `POST /memory/:id/undo`. Limits and budgets are zod config (`AGENTBASE_MEMORY_*`). Deviations, for the owner to confirm: (1) P17.3 is not built, so the epoch is the harness session: the snapshot is rebuilt when the harness session starts over, and there is no compaction hook (D4, P17.3 D7). (2) Recall ranks with `ts_rank_cd` and a floor of 0.2, words only; the time search is `session_search`'s only. (3) B-118: `simple`, untested against `spanish`. (4) B-124: paths from Claude Code's Write and Edit only. (5) B-125 built as A: `session_search` returns bot replies. (6) No CLI commands; the API is the interface. (7) Memory is wired only for a bot's turn whose sender is known. (8) Outside detection reads stored events, so a tool call not yet stored when the memory call arrives is missed; the window is one poll. | Rejected: a separate memory service (the gateway already holds the placeholder check and the database); recall in the system prompt (breaks the cache); `ts_rank` with floor 0.1 (it drops a single close match in a short message) | owner gate B-125 open: built as A (proposed); implementer, this chat (implement P17.2 with zod and no hardcoded values) |
