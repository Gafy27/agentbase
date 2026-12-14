# Git and the GitHub command line through a proxy: settings, host mapping and precedents

**Kind:** module
**Source:** [git HTTP protocol](https://git-scm.com/docs/http-protocol), [git config](https://git-scm.com/docs/git-config), [GitHub CLI environment manual](https://cli.github.com/manual/gh_help_environment), [GitHub CLI host code](https://github.com/cli/cli/blob/trunk/internal/ghinstance/host.go) (read 2026-12-02); [Authenticating as an installation](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-as-a-github-app-installation); Hoplite per the Phase 9 note [Hoplite's subscription model](../../phase-9/indexing/HOPLITE_SUBSCRIPTION_MODEL.md); Yoke's [GitHub App permissions](https://app.upyoke.com/docs/github/permissions) (a third-party product document); bot commit identity from users' posts: [Jamie Tanna](https://www.jvt.me/posts/2023/04/20/github-app-email-address/), [josh-ops](https://josh-ops.com/posts/github-apps-commit-email/).
**Concerns:** the Phase 12 objective: git and the GitHub command line in a sandbox with no real GitHub credential.
**Verdict axis:** proposal
**Status:** draft

**Question:** How can git over HTTPS and the GitHub command line reach GitHub through a proxy that swaps in a token, and what do others do?

## Answer in plain language

Git over HTTP sends a reference-listing request for a named service and then posts to the fetch or push service. GitHub accepts a token as the password with the user name `x-access-token`. Git can be pointed at a proxy without a file: environment pairs add configuration at run time, one setting rewrites any address that starts with GitHub's to the proxy's, and another adds a header for a given address. [S]

The GitHub command line treats any host other than GitHub's own, a `ghe.com` host or a local test host as an Enterprise Server host. For such a host it reads the token from the enterprise token variable, calls REST under the host plus `/api/v3/` and GraphQL at the host plus `/api/graphql`. A proxy that answers on those paths and maps them to GitHub's API host can therefore stand in, if the command line's other checks accept it. No source read shows that end to end. [S for the settings, G for the result]

Two products do something close. Hoplite mints a short-lived, repository-scoped token per operation outside the sandbox shell, per its public pages. Yoke documents an installation token minted per operation and a URL-scoped extra header supplied per git command, so the token is never in the stored remote. Neither uses a placeholder and a proxy. [S]

## Why it matters for this project

It is the basis for D7 and D8. The design avoids a credential helper file in the base image, since the settings travel in the environment, and relies on the proxy rewriting only the headers that name GitHub's hosts. [I]

## How it works

The sandbox's git sees a remote on GitHub's address, rewrites it to the proxy host, sends the placeholder as the basic password in an extra header, and the proxy swaps in an installation token for the owner named in the path. For the command line, the host variable names the proxy; REST calls go to the proxy under the version prefix and are mapped to the API host. A pagination link in a REST reply names the API host, so the proxy rewrites that header to the proxy host, or the client would send the placeholder to GitHub directly. [I]

## Key findings and evidence

| Claim | Source |
|-------|--------|
| Smart HTTP: a reference request with one service parameter, then posts to the fetch and push services | git HTTP protocol [S] |
| A rewrite setting replaces an address prefix; extra headers can be set, and per-URL settings exist | git config [S] |
| Environment pairs add run-time configuration and are overridden only by explicit options | git config, GIT_CONFIG_COUNT [S] |
| An installation token is the HTTP password with the user name `x-access-token`; the contents permission is needed | Authenticating as an installation [S] |
| The command line treats unknown hosts as Enterprise Server; REST prefix and GraphQL path as stated | CLI environment manual; host code [S] |
| Hoplite: short-lived, repository-scoped token per operation, kept out of the raw shell | Phase 9 Hoplite note [S] |
| Yoke: per-operation installation token; URL-scoped extra header per command; token not in the stored remote | Yoke permissions page [S, third-party] |
| Bot commit address: the bot user's numeric id plus the app name in brackets at GitHub's noreply domain | Users' posts, not GitHub's pages [S, third-party] |

## Limits and unknowns

Nothing was run: no clone, push or command line call went through a proxy. Request-size limits at the tunnel were not found. See P12.1 B-82 to B-84 and B-89. [G]

## Research recommendation

**Recommendation:** adapt: environment-based git settings and the Enterprise-host mapping for the command line, with header-only rewrites.
**Considered:** a credential helper script in the image (a file to maintain); TLS interception with a certificate authority in the sandbox (rejected: a trusted root in every sandbox).
**Why / consequences:** no credential on disk; the proxy must map two path layouts and rewrite two headers.
**Do not copy:** per-command tokens placed in the sandbox, as Yoke's own shell commands do.

## Technical references

### Source documentation

See the Source line.

### File map

#### P0 — read first

| File / source | What question it helps verify |
|---------------|-------------------------------|
| CLI host code | How addresses are built for an unknown host |
| git config page | Environment configuration and rewrites |

#### Skip

| Path / source | Why it is outside this question |
|---------------|---------------------------------|
| Git over SSH | GitHub Apps do not use SSH keys here |

### See also

[P12.1](../PHASE12_P12.1_CONNECTOR_PROXY.md) D7, D8; [GITHUB_APP_TOKENS_AND_SCOPES.md](GITHUB_APP_TOKENS_AND_SCOPES.md).
