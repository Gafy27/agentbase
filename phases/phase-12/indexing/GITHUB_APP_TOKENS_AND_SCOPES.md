# GitHub App tokens and scopes: installation tokens, user tokens and the connect flow

**Kind:** module
**Source:** GitHub Docs read 2026-12-02: [Generating an installation access token](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app), [Authenticating as an installation](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-as-a-github-app-installation), [Generating a user access token](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app), [Refreshing user access tokens](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/refreshing-user-access-tokens), [About the setup URL](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/about-the-setup-url), [Choosing permissions](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/choosing-permissions-for-a-github-app), [Best practices](https://docs.github.com/en/apps/creating-github-apps/about-creating-github-apps/best-practices-for-creating-a-github-app), [REST endpoints for app installations](https://docs.github.com/en/rest/apps/installations).
**Concerns:** the Phase 12 objective: a GitHub connector with a short-lived, repository-scoped token minted outside the sandbox.
**Verdict axis:** live
**Status:** draft

**Question:** How does a GitHub App get a token for a set of repositories, how long does it last, and how does a person connect an installation from a command line?

## Answer in plain language

A GitHub App signs a short-lived app token with its private key and asks GitHub for an installation access token for one installation. The token expires after one hour. The request may name up to 500 repositories, by name or id, and a set of permissions; both can only narrow what the installation was granted. Without them the token gets everything the installation has. GitHub now rolls out a stateless token format that may not be 40 characters long. An installation token also works as the password for git over HTTP when the app has the contents permission. [S]

A user access token is different: it acts as the person, limited to what both the person and the app may do. It expires after eight hours when expiry is on, and its refresh token lasts six months but works only once. A user token can name a single repository at most. The device flow, made for command lines, needs only the app's client id. With a user token the app can list the installations the person can reach and the repositories in each. [S]

GitHub warns that the installation id in the redirect after an install can be spoofed, and says to get a user token for the person and check that the installation belongs to them. GitHub also says the app's private key grants access to every account the app is installed on and should live in a key vault, ideally sign-only. [S]

## Why it matters for this project

It sets D5 (connect by device flow, then list the person's installations, with no setup redirect), D6 (an installation token per turn, scoped by repository and permission, held in memory) and D8 (a user token is later work). [I]

## How it works

Connect: the service starts the device flow with the client id, shows the user code, polls until the person authorizes, lists the installations and their repositories with the user token, records the chosen installation and repository ids and the person's GitHub user id, and discards the token. Per turn: the proxy signs an app token, posts for an installation token naming the repository ids and permission levels, and keeps the result in memory. [I]

## Key findings and evidence

| Claim | Source |
|-------|--------|
| Installation tokens expire after one hour; up to 500 repositories; permissions cannot exceed the grant | Generating an installation access token [S] |
| New tokens use a stateless format and may not be 40 characters | same page [S] |
| An installation token or a user token can be the HTTP password for git; the contents permission is needed; workflows is separate | Choosing permissions; Authenticating as an installation [S] |
| A user token has only the permissions both the user and the app have; eight-hour expiry; refresh token six months; a used refresh token stops working | User access token; Refreshing [S] |
| A user token can name one repository | User access token, `repository_id` parameter [S] |
| The device flow needs the client id and suits command lines | User access token; device flow section [S] |
| The setup redirect's installation id can be spoofed; verify with a user token | About the setup URL [S] |
| The private key grants access to every installed account; store it in a key vault, sign-only if possible | Best practices [S] |
| Endpoints exist to list the user's installations and their repositories, and to revoke an installation token | REST endpoints for app installations (headings read) [S] |

## Limits and unknowns

Not tested: revocation of the stateless token, rate limits with many parallel turns, and single sign-on behavior (P12.1 B-86 to B-88, B-92). The endpoints' response shapes were not read in full. [G]

## Research recommendation

**Recommendation:** adopt the installation token per turn; adopt the device flow with the installations list; defer stored user tokens.
**Considered:** the web flow with setup and callback routes (the spoofable id); a stored user token now (rotating secret).
**Why / consequences:** the sandbox never holds a token and GitHub enforces the repository limit.
**Do not copy:** the assumption that tokens are 40 characters.

## Technical references

### Source documentation

See the Source line.

### File map

#### P0 — read first

| File / source | What question it helps verify |
|---------------|-------------------------------|
| Generating an installation access token | Expiry and scoping |
| About the setup URL | Why not a setup redirect |

#### Skip

| Path / source | Why it is outside this question |
|---------------|---------------------------------|
| Webhooks pages | The design uses none in v1 |

### See also

[P12.1](../PHASE12_P12.1_CONNECTOR_PROXY.md) D5, D6, D8; [GIT_AND_GH_THROUGH_A_PROXY.md](GIT_AND_GH_THROUGH_A_PROXY.md).
