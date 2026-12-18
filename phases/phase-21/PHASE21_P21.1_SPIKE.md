# P21.1 — Spike: verify before building

**Goal:** replace each "unverified" claim in [docs/acp-integration.md](../../docs/acp-integration.md) section 13 with a captured fact, or change the design.

## Steps

1. **Stub agent.** A ~40-line ACP agent that answers `initialize`, `session/new` and `session/prompt`, and logs every message it receives. Configure it as the command in both clients.
2. **T3 Code.** Record: `clientInfo`, protocol versions offered, `fs`/`terminal` flags, `cwd` in a project and in a subfolder, how a failing command shows, what each thread mode does with `session/request_permission`, and what rollback does.
3. **Zed.** Same items, plus how a permission request and an error are shown. Logs via `dev: open acp logs`.
4. **Headless Claude Code,** in a throwaway sandbox: record `stream-json` line shapes, whether a `PreToolUse` hook can block and answer, the hook timeout setting, the bypass-permissions flag, `--permission-prompt-tool`, and the error line for an expired login.
5. **Refresh-token sharing** (only if Q5 picks subscription login): two sandboxes, one login, force a refresh in both; record whether one invalidates the other.
6. **Pin the ACP v1 schema version** used by the adapter and its tests.

## Done when

- Section 13 of the design has a result next to every row, and every "unverified" tag is removed or kept with a reason.
- B-1 is closed, or the design names what changed.
- Captures stay on the user's computer; nothing from the spike is published.
