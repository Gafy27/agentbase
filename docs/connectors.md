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
| `firecrawl` | `FIRECRAWL_API_KEY` / `FIRECRAWL_API_URL` for web scraping | An API key | Through the gateway, with a placeholder |
| `mcp` | A remote MCP server, given to the agent's MCP config | Name, https URL, header name, header value | Through the gateway, with a placeholder |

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

## Gateway connectors

Firecrawl and MCP never put your key in the sandbox. The sandbox gets the gateway's address and a placeholder minted
for the session. The gateway ([`src/gateway/core.ts`](../src/gateway/core.ts)):

1. picks the connector from the request's host (`firecrawl.localhost`, `mcp.localhost`);
2. checks the placeholder belongs to a live session and to this connector;
3. matches the route against the definition (anything else is refused), and runs the route's check;
4. replaces the placeholder with the real credential and relays the request to the upstream;
5. limits concurrent requests per credential (`limits.inFlight`).

Ending a session deletes its placeholders. The gateway must be reachable from the sandbox: with a cloud sandbox, that
means exposing it (see [deployment.md](deployment.md#exposing-the-gateway)). Point `AGENTBASE_FIRECRAWL_UPSTREAM` at a
self-hosted Firecrawl if you run one.

MCP server URLs are checked before they are stored: https only, no credentials in the URL, and no private, loopback
or link-local address (see `ssrf` in [configuration.md](configuration.md#gateway-safety-ssrf)).

## Adding a git provider

A git provider is one file in `src/connectors/git/`, one line in the git registry, and a connector definition.

1. **Implement `GitProvider`** ([`src/connectors/git/provider.ts`](../src/connectors/git/provider.ts)) in
   `src/connectors/git/<name>.ts`:
   - `id`: the connector name.
   - `hosts(details)`: the hostnames it serves, from the connection's stored details for self-managed instances.
   - `httpsCredential(token)`: the username and password git sends.
   - `proxyAuth(kind)`: the auth the gateway would inject for git or API requests.
   - `cacheEntry(token, details)`: the entry written into the sandbox's token cache.
   - Optional `cli` (a CLI wrapper like `gh`) and `store(input)` (extra connect fields, like GitLab's base URL).
2. **Register it** in `gitProviders` ([`src/connectors/git/registry.ts`](../src/connectors/git/registry.ts)).
3. **Add a connector definition**, `src/connectors/<name>/definition.ts` and `hooks.ts`, with `credential: "direct"`,
   `connect: "secret"`, any `fields`, and `secretPatterns` for its token format (so a token never leaks into a
   patch). Copy `src/connectors/gitlab/`.
4. **Register the definition** in `registry` ([`src/gateway/registry.ts`](../src/gateway/registry.ts)).
5. **Test** in [`src/connectors/git/provider.test.ts`](../src/connectors/git/provider.test.ts): hosts, credential shape and
   cache entry. `src/connectors/github/direct.test.ts` runs real git against the credential helper.

## Adding a connector

A gateway connector is one folder and one line. The gateway core never names a connector.

1. **Write the definition**, `src/connectors/<name>/definition.ts`, with `defineConnector`
   ([`src/gateway/definition.ts`](../src/gateway/definition.ts)). The fields that matter most:
   - `host`: the env key holding the address a sandbox reaches the connector at (add it to `connectors` in
     [`src/config.ts`](../src/config.ts)).
   - `upstreams`: upstream names to the env keys holding their addresses.
   - `routes`: method, path pattern, upstream, auth (`"bearer"`, `{ basic }` or `{ header }`) and an optional
     body check. Anything not listed is refused.
   - `deny`: paths refused before routing, such as ones that mint or manage credentials.
   - `credential`: `"sealed"` for gateway connectors.
   - `connect`: `"secret"` (one hidden key) or `"upstream"` (fields the person types, with `kind: "user-host"`).
   - `refusal` and `messages`: the error shapes the agent sees.
   - `secretPatterns`: the key's format, for the credential scanner.
2. **Write the hooks**, `hooks.ts`: at least `sandbox()`, which returns the environment a session gets (address and
   placeholder, never the key), or `servers()` for an MCP-style tool server.
3. **Register it** in `registry` ([`src/gateway/registry.ts`](../src/gateway/registry.ts)). Each definition is
   checked when the server starts, so a bad route stops the process instead of a request.
4. **Test** it like [`src/connectors/mcp/gateway.test.ts`](../src/connectors/mcp/gateway.test.ts): a fake upstream, a
   placeholder, and the requests that must pass and be refused.
