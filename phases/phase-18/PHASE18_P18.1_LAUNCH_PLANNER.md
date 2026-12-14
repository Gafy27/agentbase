# P18.1 Launch planner: one function builds a Claude Code launch for a turn and an interactive session

Status: DONE (pass 3, 2026-12-10). Implemented. Open: Q141 (built as recommended, owner to confirm). Blocker B-128 gates P18.2; B-129 answered.
Depends on: [P2.1](../phase-2/README.md) (claim and lease), [P3.2](../phase-3/README.md) (harness adapters), [P10.1](../phase-10/README.md) (model placeholder), [P12.1](../phase-12/README.md) and [P15.2](../phase-15/README.md) (connector placeholders, gateway), [P17.2](../phase-17/PHASE17_P17.2_MEMORY.md) (memory), [P17.3](../phase-17/PHASE17_P17.3_CONTEXT_EPOCHS.md) (brief).
Amends: [P3.2](../phase-3/README.md) (the adapter's `command` takes a mode).

## Design

`runTurn` in `src/worker/turn.ts` builds the Claude Code launch inline, in its start branch. An interactive terminal session needs the same launch, and a second copy would drift. The launch moves to one planner in `src/session/launch.ts`:

```
runTurn (worker)  ──┐
                    ├── planLaunch(db, cfg, input) ──► { env, spec, prompt, notices, audit }
interactive (P18.2) ┘                                          │
                                 launchCommand(plan, launch) = env prefix + harness.command(spec, launch)
                                                               │
                          turn: sandbox.start(command)     interactive: returned to the CLI
```

## Invariants

- **L1** The plan holds no credential. `env` and `spec` carry placeholders and addresses only.
- **L2** For fixed inputs, the turn command is byte-identical before and after this unit. A reattach (`process_id` and `log_path` already set) mints no placeholders and starts no harness.
- **L3** A turn plan and an interactive plan for the same inputs have equal `env`, `spec.mcp_servers` and `spec.permissions`. Only the mode flags differ.
- **L4** The connector notices post before the harness starts, and `turn.connections` is written in the start branch.

**Non-goals:** provider-specific code in the planner (the InstaBox shell is P18.2); any change to what a connector may do or to the model proxy; a Codex launch (refused until B-122).

## Input and output

`LaunchInput` (zod, in `launch.ts`): `mode` (`"turn"` or `"interactive"`), `org`, `session`, `message` (the message whose placeholders are minted), `user`, `harness`, `model`, `bot`, `text` (null in interactive mode), `brief`, `harness_session_id`.

`LaunchPlan`: `env` (model proxy URL and placeholder, one placeholder per connector; no credential), `spec` (`HarnessSpec` with MCP servers and permissions), `prompt` (empty in interactive mode), `notices`, `audit` (the caller writes it under its own action name).

## Decisions

### D1 — One planner, two modes

`planLaunch(db, cfg, input)` calls `planTools`, `mintPlaceholder`, `toolEnv`, `toolServers`, `memoryServer`, `prepareMemory` (only when `bot` and `user` are both set, as turns do today), `harnessSpec` and `withServers`. `launchCommand(plan, launch)` puts the env prefix (`NAME=quote(value)`) before the adapter's output. It returns the string `runTurn` builds today. Two exports.

The caller writes `audit`: `turn.connections` for turns, `session.connections` for interactive starts.

### D2 — The message id is an input

`mintPlaceholder` is keyed by message. An interactive start creates its message before it calls the planner (P18.2 D1).

### D3 — The memory placeholder stays in the MCP server header

Today the memory placeholder is the header of `memoryServer(url, placeholder)`, not an environment variable. Putting it in `env` adds a variable to the command prefix and breaks L2. The planner keeps it in `spec.mcp_servers`. `env` holds model and connector placeholders only. Q141 asks the owner to confirm.

### D4 — The adapter takes a mode, as a union

```ts
type Launch =
  | { mode: "turn"; prompt: string; resumeId: string | null }
  | { mode: "interactive"; harnessSession: { id: string; resume: boolean } };

command(spec: HarnessSpec, launch: Launch): string;
```

A union, so a turn cannot be built without a prompt and an interactive launch cannot carry one.

- **`turn`** returns today's string, unchanged: `-p`, `--output-format stream-json`, `--verbose`, `--include-partial-messages`, `--model`, `--permission-mode`, `--append-system-prompt`, `--mcp-config`, `--settings`, `--resume` when set, then `-- <prompt>`.
- **`interactive`** drops `-p`, the three stream flags, `--` and the prompt. It keeps `CLAUDE_CONFIG_DIR`, `--model`, `--permission-mode`, `--append-system-prompt`, `--mcp-config` and `--settings`. It adds `--session-id <id>` when `resume` is false and `--resume <id>` when it is true. `--session-id` is in `claude --help` but has not been run (B-128).

`codex.ts` changes only to match the type. The caller refuses a Codex interactive launch.

### D5 — Credential and payer checks stay with the caller

`runTurn` checks `PROXIED[harness]` and `payers()` before any sandbox exists (P9.1 D3, P10.1). That order stays. The planner runs after `ensureMachine` (D6), so it cannot own the payer check. It throws if `PROXIED[harness]` is missing; callers refuse before they reach it. `turn.paid_by` stays in `runTurn`.

### D6 — The planner runs where the harness starts

In `runTurn` the planner runs in the branch that starts the harness (`!pid || !logPath`), where `tools`, `notices` and placeholders are used today. `planTools`, a database read, now runs after `ensureMachine`, where it ran before. The command, notices and audit do not change, and notices still post before `sandbox.start`.

### D7 — An interactive launch has no prompt

No message means no recall and no brief. Connections and memory reach the sandbox through the spec. v1 passes `bot: null`, so memory does not apply (P18.2 D1). The bot path stays in the planner for later.

### D8 — Snapshot first

The first build step is a test that records the current turn command for a fixed turn. Placeholders are random, so the test stubs the random source that `mintPlaceholder` uses. No seam is added to production code. Whether that source can be stubbed is checked before the snapshot is written (B-129). The snapshot must pass unchanged after each later step.

## Open questions and blockers

| Id | Question or blocker | Recommendation |
|----|---------------------|----------------|
| Q141 | Memory placeholder as an environment variable (the brief's wording) or in the memory MCP server's header? | Header (D3). An environment variable changes the turn command, which L2 forbids. If the owner wants `env`, the owner accepts that one named command change. |
| B-128 | `claude --session-id <uuid>` is in `claude --help` but has not been run | Run it once in a non-production local sandbox before the P18.2 build. |
| B-129 | Can the random source `mintPlaceholder` uses be stubbed without a production seam? | Read `src/storage/store.ts` before writing the snapshot test. |

## Code locations (2026-12-10)

- Launch today: `runTurn`'s start branch, `src/worker/turn.ts`.
- Claude Code adapter `command`: `src/harness/claude-code.ts`. `HarnessSpec`: `src/harness/spec.ts`.

## Changelog

| Pass | Date | Ids | Change | Rejected | Picked by |
|------|------|-----|--------|----------|-----------|
| 1 | 2026-12-10 | G1–G3, D1–D8, L1–L3; Q141–Q142, B-128–B-129 | First pass. One planner for turns and interactive sessions; a mode-aware adapter whose turn output is unchanged; the snapshot test is the first build step. | Memory placeholder in `env` (D3): changes the turn command. Planner owns the payer check (D5): it must run before the sandbox exists. Flag plus optional fields for the adapter mode (D4): allows an invalid launch. | designer, from the owner's brief of 2026-12-10 |
| 2 | 2026-12-10 | L1–L4, D1–D8; Q141, B-128–B-129 | Simplified. Goals merged into invariants (L2 and L3 are the old G2 and G3). Removed the `shared` input (no decision used it), the planner-ordering note, and the code line numbers. Q142 is answered in P18.2 D1 and retired. | Keeping goals and invariants as two lists: they said the same thing twice. | designer's cut, this chat (roast request) |
| 3 | 2026-12-10 | D1–D8, L1–L3; Q141 (as recommended), B-128 (open, P18.2 gate), B-129 (answered) | Implemented. `src/session/launch.ts` holds `planLaunch` and `launchCommand`; the Claude Code and Codex adapters take the `Launch` union; `runTurn` calls the planner in its start branch. The snapshot test (`src/worker/worker.test.ts`, `src/worker/turn-command.snapshot.txt`) passes unchanged, with placeholders and the connection id normalized rather than stubbed (B-129). Deviations: `shared` stays a planner input, since `planTools` needs it for L2; `mode` is not a planner input, since the planner reads none; `launchCommand` takes the adapter as its first argument. | Stubbing `randomBytes` for the snapshot (B-129). Keeping `mode` in the planner input, unused. | implementer, this chat |
