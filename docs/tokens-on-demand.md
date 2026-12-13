# Tokens on demand: git and gh talk to GitHub directly

Status: implemented and tested against a local stand-in and real `git`. Not yet proved against GitHub itself, and the branch rule is not yet applied at bind: see "Not yet proved" and "The rulesets".

## The decision

The gateway is a token authority, not a proxy. Git and gh in a sandbox talk to github.com and api.github.com directly. The sandbox asks the gateway for a token, and the App's private key never leaves the gateway.

A session holds one short-lived token at a time. At session start the launch seeds it: one session-wide token, narrowed to the session's repositories and access level, is minted and cached with its expiry, owner-only, in the sandbox. Git's helper answers from that cache. It asks the gateway again only when less than ten minutes of the token remain (`REFRESH_MS` in `src/connectors/github/sandbox-files.ts`). So:

- a valid cached token keeps git and gh working with the gateway down, for the rest of its life (at most an hour);
- a session of any length still gets fresh tokens, because the refresh happens inside the window;
- nothing outlives the token: the cache is removed and rewritten on every launch.

## The mint endpoint

`POST /agentbase/github/token` on the GitHub connector's gateway address (`AGENTBASE_GITHUB_URL`). It is the only path the GitHub connector answers. Any other path is 404, and any other method on it is 405.

- Authenticated by the sandbox's placeholder (`Authorization: Bearer agb_…`). The placeholder must belong to the session named in the body, or the answer is 401.
- Body: `{ "session": "<claude session id>", "repositories": ["owner/name", …] }`. `repositories` is optional; omitted means every repository the session is bound to.
- A repository the session is not bound to is refused with 403 before GitHub is asked.
- The gateway calls `POST /app/installations/{id}/access_tokens` with `repositories` (names) and `permissions` (contents, pull_requests and issues, each at the session's access level). GitHub does the narrowing. The App's permissions are the ceiling, so a permission is only ever requested at the access level and never added to.
- The answer is `{ token, expires_at, permissions, repositories }`, with the permissions and repositories (as `owner/name` strings) GitHub actually granted.
- Each minted token is recorded against its session so it can be revoked when the session ends.

## The helpers and the cache in the sandbox

Written on every launch into `/tmp/agentbase/bin` (`src/connectors/github/sandbox-files.ts`), with that directory first on PATH. The launch (`src/session/interactive.ts`) runs, in order: it places the files, then the setup, then the harness.

The setup (`sandboxSetup` in `src/connectors/github/hooks.ts`) is:

1. `rm -f /tmp/agentbase/cache/github-token.json`, so nothing from an earlier session on a reused image is ever read;
2. `git-credential-agentbase seed`, which mints one session-wide token, writes it to the cache (mode 0600, via a temporary file and a rename), and logs gh in with it. The token goes to gh on stdin, never on a command line. A failed seed prints a notice and leaves no cache; the session still starts, and git and gh then fail closed on their own.

The programs:

- `git-credential-agentbase`: git's credential helper, configured as `credential.https://github.com.helper`, with `credential.helper` reset first so the image's own helpers (such as `store`) do not run, and `useHttpPath` on. `get` answers from the cache when it is fresh and covers the repository. Otherwise it refreshes the cache inside the window, or, if the refresh is refused and the cache does not cover the repository, asks for that repository alone. If nothing works, it fails closed. `store` and `erase` do nothing. Nothing is written to `~/.git-credentials` or anywhere else. The launch sets no remote URL rewrites.
- `gh`: a wrapper. Before each run it calls `git-credential-agentbase ensure`, which refreshes the cache and gh's login only inside the window, then runs the real gh. It sets no `GH_TOKEN`: gh uses the login the seed gave it.

Fail closed: if the gateway is unreachable and no usable cached token exists, the helper exits non-zero and prints nothing. Git then has no credentials and, with `GIT_TERMINAL_PROMPT=0`, fails. It does not fall back to anonymous access.

The cache is per sandbox. Read and write sessions do not share a cache, so one session's token is never used by the other.

What the box holds: one cached token at a time, in one owner-only file, expiring within the hour. Nothing else on the box holds a GitHub token: not the environment, not `~/.git-credentials`. gh's own login holds the same token while it is valid; the wrapper refreshes that login together with the cache.

## Where each rule lives now

| Rule | Before | Now |
|---|---|---|
| Repository scope | Gateway checked each request | At mint: the gateway refuses a repository outside the session, and GitHub only issues a token for the named repositories |
| Permission scope | Gateway checked each request | At mint: GitHub enforces the requested permissions |
| Pushes only to agent branches | Gateway parsed the push command list | GitHub rulesets (see "The rulesets"). A token cannot express a branch prefix. **Not yet applied at bind** |
| GraphQL and REST write allowlist | Gateway parsed each request | **Deleted.** See "What this gives up" |
| Session end | Placeholders deleted with the machine | Ending a session (`endClaudeSession`) or destroying its machine deletes its placeholders and revokes its tokens (`DELETE /installation/token`) |

## The rulesets

The branch rule is not in any token, so it is a GitHub ruleset. `ensureRulesets` in `src/connectors/github/app.ts` creates or updates two rulesets on a bound repository, each with no bypass actors:

1. **`agentbase: default branch`**: blocks deletion of the default branch and non-fast-forward updates, and requires every change to it to go through a pull request (no approval count, so no reviewer is needed).
2. **`agentbase: other branches are read-only`**: blocks updates to every branch except `agentbase/**` and the default branch. This is the branch prefix: the agent can push `agentbase/…`, and nothing else.

Both rulesets are created with a token the App mints for that one repository with `administration: write` and `metadata: read`. That token is revoked after use. A refusal from GitHub fails with its reason and names the ruleset.

Requirements:

- The App needs `administration: write` and `metadata: read` in its settings. Installation tokens can only ask for what the App has, so without `administration` the call is refused with GitHub's reason.
- Rulesets on private repositories need a GitHub plan that supports them.

**Status: not yet wired into the bind.** `ensureRulesets` is implemented and tested against a fake GitHub, but nothing calls it yet. The bind runs in the API, and the API's device flow is built without the App's private key (D7). Calling the ruleset API needs a signed App JWT, so the bind either needs the key (a change to D7) or a gateway route that does the call. Until one of those lands, a bound repository has no ruleset, and the branch rule is not enforced.

### What this gives up

- Per-request rules. The old proxy refused a REST merge or a ref update and a GraphQL merge. With the direct path, those are allowed by whatever the token's permissions allow: a token with `pull_requests: write` can merge a pull request, and `contents: write` can create or update refs. Only the rulesets stop a write to a protected branch.
- Egress control. Git and gh now reach github.com and api.github.com from the sandbox itself. The sandbox's provider must allow those two hosts. Before, only the gateway address was needed.

## Revocation and what it does not cover

- Ending a session revokes each token it was given, and deletes its placeholders. A revocation that fails is logged; the token expires within the hour.
- The record of which tokens belong to which session is in memory, in the process that serves both the API and the gateway (`serve/main.ts`). If that process restarts, revocation for tokens already issued is lost, and those tokens last until their expiry, at most an hour.
- A Claude session that is not ended (its CLI is killed) keeps its placeholders until the machine is destroyed or the session is ended.
- A cached token is revoked when its session ends only if the gateway is up to revoke it. Otherwise it expires within the hour.

## Database

`placeholders` gained a `session` column. `migrate()` adds it to a database made before this change, because `CREATE TABLE IF NOT EXISTS` does not change an existing table.

## Tests

- `src/connectors/github/direct.test.ts` runs the gateway, the helpers, the cache and real `git` against a local stand-in. The stand-in plays GitHub's API and smart HTTP service, and refuses what GitHub would: an unknown or revoked token, a token for another repository, a write with read access, and (as a stand-in for the ruleset) a push to `main`. It is not GitHub. Tests cover: the seed and the cache's owner-only mode; a push outside the refresh window using the cache with no gateway call; a push inside the window minting once and rewriting the cache; a clone and a feature-branch push with the gateway stopped; a failed seed leaving no cache and git failing closed; two sessions with different tokens in different caches; a reused image getting new helpers and a new cache, with the previous session's token gone; gh logged in on stdin with no `GH_TOKEN`.
- `src/connectors/github/app.test.ts` checks the ruleset bodies, the administration-only token, the update-on-rebind, and a refusal's reason, against a fake GitHub.
- No test reaches a real gh or GitHub: the test environment puts a refusing `gh` first on PATH.

## Not yet proved

These claims are proved only against the stand-in, or not at all. None has been run against github.com.

1. **A session that runs past the first token's life still pushes.** Proved with the cache moved into the refresh window on the real clock. A live session of several hours has not been run.
2. **A push to main is refused by GitHub, not by agentbase.** Not proved. agentbase does not check branches at all. The stand-in refuses main on the wire. The real refusal needs the rulesets above, applied to a real repository, and the bind does not apply them yet.
3. **A token minted for repo A gets 403 on repo B.** The gateway's refusal (before any mint) is proved. GitHub's own 403 for a token used on another repository is not proved; the stand-in enforces it.
4. **Stopping the gateway leaves GitHub working while a valid cached token exists, and fails closed when none does.** Proved with real git against the stand-in: a feature-branch push succeeds with the gateway stopped, and a clone with no cache fails. Not proved against GitHub, and not proved with gh.
5. **The token is unreadable from `ps`, the session log and the session row.** Not checked. The design keeps it out of argv and the environment; a process listing has not been run against a live sandbox.
6. **Warm pool.** Proved on a simulated reused image: the helpers are rewritten and the cache is replaced on every launch. Not checked on a real warm-pool machine.
7. **gh with the real gh binary.** The login is given on stdin and the wrapper refreshes it, proved with a stand-in gh. Not run with the real gh, which may write its own config elsewhere.

The spec's request to delete `src/connectors/github/hooks.ts` was not followed in full. The rewriting is removed, but the hooks file still holds the token endpoint, the repository coverage, the options, the setup and the device flow, which the connector framework needs.
