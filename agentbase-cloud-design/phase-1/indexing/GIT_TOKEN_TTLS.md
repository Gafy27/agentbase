# Git token lifetimes and usernames

Each fact was read on 2026-12-15 from the vendor's own documentation.

| Forge | Credential the cloud mints | Lifetime | Git username over HTTPS | Refresh behavior | Source |
|-------|----------------------------|----------|-------------------------|------------------|--------|
| GitHub | GitHub App installation access token | "The installation access token will expire after 1 hour." The response carries `expires_at`. | `x-access-token` (existing code in `src/connectors/git/github.ts`) | No refresh: mint a new one with the App JWT | [GitHub Docs: generating an installation access token](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app) |
| GitLab | OAuth access token | `expires_in: 7200` (2 h) in the token response | Any string; GitLab recommends `oauth2` | A refresh **invalidates the old access and refresh token** and returns new ones. A refresh token works after the access token expires. | [GitLab Docs: OAuth 2.0 identity provider API](https://docs.gitlab.com/api/oauth2/) |
| Bitbucket Cloud | OAuth 2.0 access token (OAuth consumer) | "Our access tokens expire in two hours." | Literal `x-token-auth` ("required") | A refresh token yields a new access token without the user | [Atlassian: Use OAuth on Bitbucket Cloud](https://support.atlassian.com/bitbucket-cloud/docs/use-oauth-on-bitbucket-cloud/) |

Consequences for the design (P1.4):

- Read the lifetime from each response (`expires_at` or `expires_in`). The configured TTLs are only a fallback, and the refresh margin is configurable per forge.
- GitLab's rotating refresh token means only one mint of a connection may run at a time. Two concurrent refreshes would invalidate each other.
- Nothing in these sources makes a branch-name prefix enforceable by the token itself. A branch-prefix rule is advisory on all three forges.
