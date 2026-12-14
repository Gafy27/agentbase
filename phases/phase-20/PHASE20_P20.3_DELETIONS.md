# P20.3 — Deletions, in order

**Goal:** delete the code the README's deletion table lists, one step at a time. After each step, `npm run typecheck` and `npm test` are green. A step that breaks the build is reverted, not patched around.

**Depends on:** P20.1 (the schema is already final).

**Rule:** a file is deleted, not emptied. No stub files, no re-exports, no `// removed` comments.

## Subphases

Each step is one commit. Run typecheck and tests before the commit.

**P20.3.1 Chat CLI and turn-only session code.**
Delete `src/cli/chat.ts`, `tui.ts`, `panes.ts`, `pane-screen.ts`, `render.ts`, `sessions.ts`, the `panes` and `chat` commands, and their tests. Delete `src/session/start.ts`, `bots.ts`, `resolve.ts`, and the turn-command branch of `src/session/launch.ts`. Keep `interactive.ts`. Keep `claude` (attach) and `machines` in `src/cli/main.ts`.
Also remove the `panes` script from `package.json`.

**P20.3.2 Chat turn path.**
Delete `src/worker/turn.ts`, `queue.ts`, `gateway.ts`, `worker.ts`, `turn-command.snapshot.txt`, and their tests (`worker.test.ts`, `gateway.test.ts`, the turn parts of `fakes.ts` and `ports.ts`). Remove the chat-only parts of `src/worker/main.ts`.

**P20.3.3 Memory.**
Delete `src/memory/` (tsvector recall, epochs, endpoint) and its tests.

**P20.3.4 Device code.**
Delete `src/api/device.ts`, `src/api/device.test.ts`, `src/storage/devices.ts`, `src/cli/daemon.ts`, and the `device_commands` code.

**P20.3.5 Org and membership code.**
Delete the org-scoped queries, org keys, memberships, invites and audit log from `src/storage/store.ts` and `src/api/server.ts`, and `src/storage/entities.ts`. Delete `src/api/members.test.ts`. Rewrite the rest against `user_id` (P20.1.5 covers the queries; this step removes the code that remains only for orgs).

**P20.3.6 Auth.**
Delete `src/auth/` in full (passwords, Google, login routes, throttle, invite codes) and its tests. Remove the `Authorization` checks that call it. Replace them with the local token check in P20.4.3.

**P20.3.7 Bootstrap.**
Delete `src/storage/bootstrap.ts` and the `bootstrap` script. `init` replaces it (P20.1.4).

**P20.3.8 Separate entry points and proxy process.**
Delete `src/api/main.ts`, `src/worker/main.ts`, and the `api`, `worker`, `proxy` scripts. Keep `src/proxy/gateway.ts` and its logic: move it into `src/serve/`, drop the separate process and `src/proxy/main.ts`. Remove `pg` from `src/proxy/main.ts` before deleting it.

**P20.3.9 Deploy files.**
Delete `Dockerfile`, `deploy/`, `.dockerignore`.

**P20.3.10 Packages.**
Remove `pg`, `@types/pg` and `@electric-sql/pglite` from `package.json`. Add nothing. Run `npm install` and commit `package-lock.json` in the same step.

**P20.3.11 Simplify in place.**
- `src/gateway/`: remove org-scoped checks. Keep the SSRF guard and relay.
- `src/connectors/firecrawl/`, `src/connectors/mcp/`: change to user scope.
- `src/connectors/github/`: **delete** if Q2 is accepted.
- `src/sandbox/` providers: keep only the provider Q3 names. Delete the rest and their tests.

## Modules the README does not list

These are open. Classify each before touching it, and record the decision in the README's Open section:

- `src/claude/` (custody, login, native, proxy), `src/harness/login.ts`, `src/harness/proxied.ts`, `src/harness/codex.ts`, `src/credentials/`. Phase 19 owns the custody and proxy here. Keep them unless P19 says otherwise.
- `src/cli/api.ts`, `src/cli/claude-shell.ts`. Check whether `claude` (attach) still uses them.
- Leftovers in the working tree: `worker.log`, `migrate-p17-3.mjs`, `instabox-sandbox.yaml`, `inspo/`, `packages/`. Confirm with the owner before deleting; they are not part of the Phase 20 spec.

## Done when

- `grep -rln "org_id\|memberships\|invites\|pg\b\|pglite\|chat\|turn" src` returns only files on the "kept" side of this list.
- Typecheck and tests are green after the last step.
- The README's deletion table has each row marked done.
