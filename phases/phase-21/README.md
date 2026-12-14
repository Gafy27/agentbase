# Phase 21 — ACP: any ACP client starts agent sessions on several machines

**Objective:** an ACP client (T3 Code and Zed first) launches `agentbase acp --machine <name>` as a local stdio process and gets a Claude Code session on that machine: a sandbox on the user's provider account, or one of the user's computers. One adapter serves every client; client-specific behavior is one profile file each.

**Status:** draft. Design only, not reviewed. Full design: [docs/acp-integration.md](../../docs/acp-integration.md). Builds on Phase 19 and 20 (local server, SQLite, machines, sandbox `start`/`poll`/`kill`).

## Decisions

- **D1 — No cloud, no tunnel.** Everything runs on the user's computers.
- **D2 — The agent is `agentbase acp --machine <name>`**, a local stdio process. One adapter; client code lives in profiles.
- **D3 — Control is outbound only.** The server drives sandboxes through the provider SDK. Devices dial out through the existing daemon.
- **D4 — The Claude login is placed in the sandbox** and Claude Code calls the model directly. Trade-off in design section 8.4.
- **D5 — A turn is a detached `claude -p --output-format stream-json` process.** The server reads its log by offset.
- **D6 — A project is a git repository.** The sandbox clones `origin`; each session gets its own branch. Only pushed work reaches the sandbox.
- **D7 — Devices use the existing daemon.** Device turn streaming is a later step.
- **D8 — Pending questions take their recommendation** unless marked open: sandbox gone → error (`--on-gone=recreate` opt-in); the server pushes `agentbase/<id>` after each turn (`--no-push` disables); private repo tokens come from the existing GitHub/Bitbucket connection via `GIT_ASKPASS` only, other hosts are public-only; a client that closes mid-turn lets the turn finish and denies new approvals.

## Open

- **Q4** Approval mechanism: `PreToolUse` hook with answer files, or `--permission-prompt-tool`. Decided by the P21.1 spike.
- **Q5** Subscription login or spend-limited API key in sandboxes. Offer both, show the mode, and resolve the legal gate (Phase 1 Q14) first. Blocks P21.6.5.

## Units

| Unit | Delivers |
|------|----------|
| [P21.1 Spike](PHASE21_P21.1_SPIKE.md) | Captured facts for T3 Code, Zed and headless Claude Code. Closes B-1. |
| [P21.2 Adapter core](PHASE21_P21.2_ADAPTER_CORE.md) | `agentbase acp`: ACP handling, project resolution, session mapping. |
| [P21.3 Turn API](PHASE21_P21.3_TURN_API.md) | `/agent-sessions`, turns, resumable events, cancel, `stream-json` → ACP updates. |
| [P21.4 Permissions](PHASE21_P21.4_PERMISSIONS.md) | `--permissions ask|edits|all` and `request_permission`. |
| [P21.5 Profiles and failures](PHASE21_P21.5_PROFILES_AND_FAILURES.md) | T3 Code and Zed profiles, failure texts, `agentbase acp --check`. |
| [P21.6 Lifecycle and git return](PHASE21_P21.6_LIFECYCLE_AND_GIT.md) | Suspend/resume, gone sandbox, push, private repos, login handling. |
| [P21.7 Devices](PHASE21_P21.7_DEVICES.md) | Device runner behind the same interface. |

**Later, not in this phase:** patching uncommitted local changes, `session/load` reattach after a restart, MCP forwarding for `http` servers. Revisit once P21.1–P21.7 are in daily use.

## Build order

1. P21.1 spike. Nothing else starts until B-1 is closed or narrowed.
2. P21.3 and P21.2 with the generic profile, tested with a scripted ACP client against one sandbox provider. `--permissions edits` only.
3. P21.4 permissions.
4. P21.5 profiles and failure texts; by-hand runs in both clients.
5. P21.6 lifecycle and git return.
6. P21.7 devices.

## Blockers

- **B-1** What T3 Code and Zed send and show, and what headless Claude Code does with hooks and `stream-json`. Closed by P21.1. Gates P21.2 onward.
