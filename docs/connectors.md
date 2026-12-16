# Connectors and git providers

Connectors give an agent in a sandbox access to outside services with your credentials. Connect one once; every
session after that gets it.

```bash
agentbase connect github
agentbase connect list
agentbase disconnect github
```

| Connector | What it gives the agent | You enter | How the sandbox gets it |
|---|---|---|---|
| `github` | `git` over HTTPS and `gh` for github.com | A token | Direct: git credential helper and `gh` wrapper |
| `gitlab` | `git` over HTTPS for gitlab.com or a self-managed GitLab | Optional base URL, then a token | Direct: git credential helper |
| `bitbucket` | `git` over HTTPS for bitbucket.org, and `BITBUCKET_API_KEY` / `BITBUCKET_API_URL` | A token | Direct: git credential helper and environment |

Tools such as Firecrawl and MCP servers are not connectors any more. They come from Composio, through one MCP server entry
per sandbox ([composio.md](composio.md)).

`GET /connectors` lists them and the fields each asks for; the CLI and the desktop app read that list.

## Git forges

All three forges share one credential path ([`src/connectors/git/sandbox.ts`](../src/connectors/git/sandbox.ts)): when a
session starts, the server opens each connected forge's token and writes an owner-only token cache in the sandbox, plus
a git credential helper configured for the forge's hosts. `git clone`, `fetch` and `push` over HTTPS then work
without any token in the environment or the repository config.

| Forge | Hosts | HTTPS username | Token to create |
|---|---|---|---|
| GitHub | `github.com` | `x-access-token` | A [fine-grained personal access token](https://github.com/settings/personal-access-tokens) with *Contents: read and write* (and *Pull requests* if the agent should open PRs) on the repositories you need. |
| GitLab | `gitlab.com`, or your base URL's host | `oauth2` | A [personal, group or project access token](https://docs.gitlab.com/user/profile/personal_access_tokens/) with `read_repository` and `write_repository` (add `api` for the API). |
| Bitbucket | `bitbucket.org` | `x-token-auth` | A [repository, project or workspace access token](https://support.atlassian.com/bitbucket-cloud/docs/access-tokens/) with repository read and write. |

For GitHub, a `gh` wrapper in the sandbox gives the GitHub CLI the same token, so `gh pr create` works.

Self-managed forges: `agentbase connect github`, `gitlab` or `bitbucket` asks for an optional base URL (GitHub Enterprise Server, GitLab self-managed, Bitbucket Data Center; Bitbucket also asks for the token's username). Git's helper then answers for that host, `gh` is pointed at it (`GH_HOST`), and a Bitbucket Data Center sandbox gets `<base>/rest/api/latest` as `BITBUCKET_API_URL`.

A token placed in the sandbox can be read by the agent. Scope it to what the agent should be able to do. Disconnecting
removes it from agentbase; sandboxes that already received it keep it until the session ends, so revoke the token at
the forge if it may have leaked.

## Adding a git connector

A git connector is one folder and one line. The core does not change.

1. **Write a git provider** in `src/connectors/git/<name>.ts`: its hosts, the HTTPS credential shape, its CLI if it has one,
   and how its secret is stored (`store`), all through the `GitProvider` interface (`src/connectors/git/provider.ts`).
   Register it in `src/connectors/git/registry.ts`.
2. **Write the definition** in `src/connectors/<name>/definition.ts` with `defineConnector` (`src/connectors/definition.ts`):
   its name, how it connects (`secret` for a pasted key, `none` otherwise), its fields, its options and defaults, and
   its `secretPatterns` for the scanner. Its hooks give the sandbox its environment and files, if any.
3. **Register it** in `src/connectors/registry.ts`.
4. **Test** it the way `src/connectors/git/provider.test.ts` does: the credential helper answers for its hosts, and a token is
   never in the environment or the repository.

A tool (an API a person wants the agent to call) is not a connector: it goes through Composio. See [composio.md](composio.md).
