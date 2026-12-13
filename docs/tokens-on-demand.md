# Tokens on demand: git and gh talk to GitHub directly

Status: implemented. Proved here against a local stand-in and real `git`. Not yet proved against GitHub itself: see "Not yet proved".

## The decision

The gateway is a token authority, not a proxy. Git and gh in a sandbox talk to github.com and api.github.com directly. The only thing a sandbox asks the gateway for is a token, at the moment it needs one. The App's private key never leaves the gateway.

There is no refresh loop. A token is minted each time git or gh needs one, so a session of any length gets a fresh token and nothing long-lived sits on the box.

## The mint endpoint

`POST /agentbase/github/token` on the GitHub connector's gateway address (`AGENTBASE_GITHUB_URL`). It is the only path the GitHub connector answers. Any other path is 404, and any other method on it is 405.

- Authenticated by the sandbox's placeholder (`Authorization: Bearer agb_…`). The placeholder must belong to the session named in the body, or the answer is 401.
- Body: `{ "session": "<claude session id>", "repositories": ["owner/name", …] }`. `repositories` is optional; omitted means every repository the session is bound to.
- A repository the session is not bound to is refused with 403 before GitHub is asked.
- The gateway calls `POST /app/installations/{id}/access_tokens` with `repositories` (names) and `permissions` (contents, pull_requests and issues, each at the session's access level). GitHub does the narrowing. The App's permissions are the ceiling, so a permission is only ever requested at the access level and never added to.
- The answer is `{ token, expires_at, permissions, repositories }`, with the permissions and repositories GitHub actually granted.
- Each minted token is recorded against its session so it can be revoked when the session ends.

## The helpers in the sandbox

Written at session start into `/tmp/agentbase/bin` (`src/connectors/github/sandbox-files.ts`), with `/tmp/agentbase/bin` first on PATH.

- `git-credential-agentbase`: git's credential helper. Configured as `credential.https://github.com.helper`, with `credential.helper` reset first so the image's own helpers (such as `store`) do not run, and `useHttpPath` on so the helper gets the repository. `get` mints a token for that one repository and prints `username=x-access-token` and the token. `store` and `erase` do nothing. Nothing is written to `~/.git-credentials` or anywhere else. The launch sets no remote URL rewrites.
- `gh`: a wrapper that mints one token for all the session's repositories, sets `GH_TOKEN` for that one run, and runs the real gh. gh has no credential helper, so this is the one place where a token is minted per run rather than per git operation. It is session-wide, not per repository.

Fail closed: if the gateway is unreachable, or refuses, the helper exits non-zero and prints nothing. Git then has no credentials and, with `GIT_TERMINAL_PROMPT=0`, fails. It does not fall back to anonymous access for an operation that needs credentials.

## Where each rule lives now

| Rule | Before | Now |
|---|---|---|
| Repository scope | Gateway checked each request | At mint: the gateway refuses a repository outside the session, and GitHub only issues a token for the named repositories |
| Permission scope | Gateway checked each request | At mint: GitHub enforces the requested permissions |
| Pushes only to agent branches | Gateway parsed the push command list | **Must be a GitHub ruleset** (see below). A token cannot express a branch prefix |
| GraphQL and REST write allowlist | Gateway parsed each request | **Deleted.** Nothing in agentbase depended on per-request rules: the proxy was the only enforcer, and it is gone. See "What this gives up" |
| Session end | Placeholders deleted with the machine | Ending a session (`endClaudeSession`) or destroying its machine deletes its placeholders and revokes its tokens (`DELETE /installation/token`) |

### The ruleset that must exist before the direct path is used

The branch rule is not in any token. Create a repository ruleset, applied to every repository the App is installed on, that:

- restricts updates and deletions of `main` (and the default branch), and
- restricts updates and deletions of every branch that does not match `agentbase/**`, so the agent's branches stay its own.

Then check it with a real refused push: from a sandbox, `git push origin HEAD:main` must be refused by GitHub. This has not been done. Nothing in this repository creates the ruleset.

### What this gives up

- Per-request rules. The old proxy refused a REST merge or a ref update and a GraphQL merge. With the direct path, those are allowed by whatever the token's permissions allow: a token with `pull_requests: write` can merge a pull request, and `contents: write` can create or update refs. Only the ruleset stops a merge or a write to a protected branch. A ruleset that requires an approving review before merging to `main` closes the merge path; it must be added with the one above.
- Egress control. Git and gh now reach github.com and api.github.com from the sandbox itself. The sandbox's provider must allow those two hosts. Before, only the gateway address was needed.

## Revocation and what it does not cover

- Ending a session revokes each token it was given, and deletes its placeholders. A revocation that fails is logged; the token expires within the hour.
- The record of which tokens belong to which session is in memory, in the process that serves both the API and the gateway (`serve/main.ts`). If that process restarts, revocation for tokens already issued is lost, and those tokens last until their expiry, at most an hour.
- A Claude session that is not ended (its CLI is killed) keeps its placeholders until the machine is destroyed or the session is ended.

## Database

`placeholders` gained a `session` column. `migrate()` adds it to a database made before this change, because `CREATE TABLE IF NOT EXISTS` does not change an existing table.

## Tests

`src/connectors/github/direct.test.ts` (15 tests) runs the gateway, the helpers and real `git` against a local stand-in. The stand-in plays GitHub's API and smart HTTP service, and refuses what GitHub would: an unknown or revoked token, a token for another repository, a write with read access, and (as a stand-in for the ruleset) a push to `main`. It is not GitHub.

## Not yet proved

These claims are proved only against the stand-in, or not at all. None has been run against github.com.

1. **A session that runs ninety minutes can still push at minute 89.** Proved with a simulated clock: a real `git push` at minute 89 succeeds with a token minted then, after the first expired at minute 60. A live 90-minute session has not been run.
2. **A push to main is refused by GitHub, not by agentbase.** Not proved. agentbase does not check branches at all. The stand-in refuses main on the wire. The real refusal needs the ruleset above, applied to a real repository.
3. **A token minted for repo A gets 403 on repo B.** The gateway's refusal (before any mint) is proved. GitHub's own 403 for a token used on another repository is not proved; the stand-in enforces it.
4. **Stopping the gateway makes git fail closed.** Proved with real git: the clone fails, and no directory is created.
5. **After a git operation the box holds no GitHub token.** Proved: no `ghs_` value in the sandbox's environment, and no `~/.git-credentials` or other file under the home directory holds one. The placeholder remains in the environment as the session's credential, and it is the only one.

The spec's request to delete `src/connectors/github/hooks.ts` was not followed in full. The rewriting is removed, but the hooks file still holds the token endpoint, the repository coverage, the options and the device flow, which the connector framework needs. It is kept for those.
