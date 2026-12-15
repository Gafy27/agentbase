# GitHub with a personal token: the sandbox reads the token file

Status: implemented and tested against a local stand-in and real `git`. Not yet run against github.com or a live sandbox: see "Not yet proved".

## The decision

GitHub is a token connection, like Bitbucket. The person pastes a personal access token once (`connect github`, typed hidden). The API seals it like any other key. When a session starts, the planner opens the token for that sandbox only, and the launch writes it into an owner-only token file in the sandbox with the helper programs. git and gh read that file. Nothing goes through the gateway, and nothing is refreshed: the token is the person's own, and GitHub enforces its scope.

There is no GitHub App, no sign-in, and no minting. The App and its private key are not used for GitHub any more.

## The flow

1. **Connect** (`connect github`, `src/cli/main.ts`). The CLI asks for the token hidden and posts it to `POST /connections`. The API seals it.
2. **Launch** (`planLaunch`, `src/session/launch.ts`). The planner opens the sealed token for the connection (the connector is `credential: "direct"`) and passes it to the connector's hooks as `key`.
3. **Files** (`sandboxFiles`, `src/connectors/github/hooks.ts`). The git helper and the token file (`/tmp/agentbase/cache/github-token.json`, mode 0600, content `{"token": …}`) are placed in the sandbox with the workspace and login.
4. **System files** (`systemFiles`, same file). Git's system config (`/etc/gitconfig`, mode 0644) names the helper by absolute path, and gh's wrapper (`/usr/local/bin/gh`, mode 0755) sits where every shell has it on PATH. The launch places them as root through `runAsRoot`, after the sandbox is ready. Best effort: a sandbox without root still launches, and the launch's notices say the system files were not placed. Agent turns place them the same way, best effort.
5. **Use.** Git finds its helper through `/etc/gitconfig` (or the same settings in the environment), so any shell can use it. The gh wrapper sets `GH_TOKEN` for each gh run from the file, so the token is in gh's own environment for that run only. Neither the system files nor the environment hold a token.

## What the sandbox holds

- The token, in one owner-only file, until the sandbox is destroyed or the next launch rewrites it.
- The helpers, which only read that file. They have no gateway address and no placeholder.
- Nothing in the environment except git's helper settings. No credential is written to `~/.git-credentials`.
- Git's system config and gh's wrapper in the system's places (`/etc/gitconfig`, `/usr/local/bin/gh`). They name the helper, never the token.

Why the system places: a profile.d script runs only for login shells, so `ssh host command` and tool-spawned processes missed it. Git calls its helper by absolute path, and `/usr/local/bin` is on PATH for every shell.

Fail closed: if the token file is missing, the helpers exit non-zero and print nothing. git has no credentials and, with `GIT_TERMINAL_PROMPT=0`, fails. Nothing falls back to anonymous access.

## What the host holds

- The sealed token, in the database, opened only to launch a session for the person who connected it.
- Nothing else for GitHub. No App key, no installation, no session tokens to revoke.

## Limits

- **The token lasts as long as the person's token does.** A personal token has its own expiry, set when it was made. This design does not refresh it, and does not revoke it when a session ends. Ending a session deletes its placeholders only.
- **Its scope is the token's own.** A fine-grained token limited to some repositories, and read-only where it should be, is the control. The helpers do not narrow it per session.
- **The branch rule is not enforced by agentbase.** A token with write access can push to `main` unless GitHub stops it. The stand-in refuses `main` only to mimic a ruleset. A repository ruleset is the control, and no code creates one for this design.
- **Egress.** Git and gh reach github.com and api.github.com from the sandbox itself. The sandbox's provider must allow both hosts.
- **Commit identity.** The bot identity from the App is gone, so commits in a sandbox use the git identity the sandbox has, or the person's configuration.

## Tests

- `src/connectors/github/direct.test.ts` runs the token file, the helpers, gh's wrapper and real `git` against a local stand-in. The stand-in checks the token on each request: an unknown token is refused with 401, a read token is refused a write with 403, and (as a stand-in for the ruleset) a push to `main` is refused. It is not GitHub.
- `src/api/server.test.ts` checks that GitHub is listed as a secret connection, like Bitbucket.
- `src/gateway/conformance.test.ts` checks that GitHub is a direct connector with no gateway route or address.
- No test reaches a real gh or GitHub.

## Not yet proved

These claims are proved only against the stand-in, or not at all.

1. **A personal token reaches github.com from a sandbox.** Not run against GitHub.
2. **A read-only token cannot push, and a write token cannot push to a protected branch.** The stand-in enforces both; GitHub's own refusal is not proved.
3. **A token is unreadable from `ps`, the session log and the session row.** The token is in the file and in gh's environment for each gh run, not in argv. Not checked on a live sandbox.
4. **Warm pool.** The token file is rewritten on every launch. Not checked on a real warm-pool machine.
5. **gh with the real gh binary.** Proved with a stand-in gh.
6. **System files on a live sandbox.** The root placement (`runAsRoot` writing `/etc/gitconfig` and `/usr/local/bin/gh`) is not run against a provider. Tests check the file contents, the modes, and that git reads the config. A sandbox without root or passwordless sudo is expected to launch without them, but that is not run.
