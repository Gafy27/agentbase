# P12.1 Connector proxy: agents use GitHub and Firecrawl without a real credential in the sandbox

Status: implemented in code (pass 2, 2026-12-02) for slices 1–5 on the proposed recommendations; the owner has not answered Q83–Q100, so each choice is the proposal as written, and any gate can still change it. Blockers B-82–B-94 stay open: nothing was run against GitHub or Firecrawl live, and the GitHub App is not registered. Slice 6 is not built.
Extends: [P10.1](../phase-10/PHASE10_P10.1_MODEL_PROXY.md) D1, D3, D8 and D10 (the model proxy becomes the first connector of a general gateway); [P9.1](../phase-9/PHASE9_P9.1_MEMBERSHIPS_USERS_ORGS_ACCOUNTS.md) D3, D5, D6 and D8 (personal and org credentials, shared sandboxes, member removal, audit); [P8.1](../phase-8/PHASE8_P8.1_SANDBOX_PROVIDER_CONNECTIONS.md) D1 (sealed keys entered hidden); [P7.1](../phase-7/PHASE7_P7.1_ECS_DEPLOYMENT_BEHIND_RIFT_TUNNEL.md) D4, D5 and D6 (secrets, tunnel hostnames, edge limits).
Proposes revisions (not edited there): [P3.3](../phase-3/PHASE3_P3.3_CREDENTIALS.md) D5 (the GitHub token as the GitHub CLI's token variable, B-17) is replaced by D7 below; [P1.1](../phase-1/PHASE1_P1.1_AGENT_SPEC.md) gains one optional top-level field in D13. It edits none of them.
Depends on: [P2.1](../phase-2/PHASE2_P2.1_TURN_WORKER.md) for turns, [P3.2](../phase-3/PHASE3_P3.2_HARNESS_ADAPTERS.md) for the harness command, [P4.1](../phase-4/PHASE4_P4.1_CLI.md) for the CLI.
Research: [what the code does today](indexing/CURRENT_CODE_STATE.md), [GitHub App tokens and scopes](indexing/GITHUB_APP_TOKENS_AND_SCOPES.md), [git and gh through a proxy](indexing/GIT_AND_GH_THROUGH_A_PROXY.md), [Firecrawl's API, key and base address](indexing/FIRECRAWL_API_AUTH_AND_BASE_URL.md), and the Phase 9 note [Hoplite's subscription model](../phase-9/indexing/HOPLITE_SUBSCRIPTION_MODEL.md) for the GitHub precedent.

**Build order:** P10.1 is first by the owner's decision of 2026-12-02. This phase follows it, because it reuses the placeholder table, the stream relay and the caller check that P10.1 builds. The owner asked for GitHub and Firecrawl as the first two connectors (t518u). [pass 1]

## Design explained

P10.1 keeps model credentials out of the sandbox. An agent also needs other tools: it clones and pushes code, opens pull requests, and reads the web. Today the design would hand it a GitHub token as an environment variable (P3.3 D5) and a Firecrawl key the same way, so anything in the sandbox could read and copy them. This phase applies the P10.1 pattern to those tools. The sandbox gets a placeholder and an address. The connector proxy checks the placeholder, finds whose connection to use, swaps in the real credential, and forwards the request. [pass 1]

Take Dana again. She runs the connect command for GitHub on her laptop. The CLI shows a short code and a GitHub address. She enters the code, GitHub asks her to authorize the agentbase GitHub App, and she picks the repositories on the install page. The service lists the installations she can reach, records the one she picked with the repository list, and forgets the token it used to check her. Later her agent names two repositories in its connector list. When she sends a message, the worker creates a placeholder for that turn and starts the harness with git and the GitHub command line pointed at the proxy. The agent runs a clone. The proxy sees the placeholder, mints a one-hour installation token limited to those two repositories, swaps it in, and forwards the git request. The reply streams back. A push from the agent shows on GitHub as the app's bot. When the turn ends the placeholder is dead, and the one-hour token expires on its own. [pass 1]

Firecrawl works the same way with less machinery. An owner adds a Firecrawl API key through the CLI with a hidden prompt, as with the provider keys of P8.1. The sandbox gets a placeholder where the key would be and the proxy's address where Firecrawl's would be. The proxy swaps the real key in. [pass 1]

The design makes fourteen choices: the gateway's shape ([D1](#d1--one-gateway-routed-by-host-and-the-model-proxy-is-its-first-connector)), the connector definition ([D2](#d2--a-connector-is-a-reviewed-definition-not-code-per-connector)), placeholders ([D3](#d3--one-placeholder-per-turn-and-connector-bound-to-its-host)), personal and org connections ([D4](#d4--personal-and-org-connections-follow-the-phase-9-rules)), the GitHub connect flow ([D5](#d5--github-connect-device-authorization-then-the-installations-the-person-can-reach)), the GitHub token ([D6](#d6--github-an-installation-token-per-turn-limited-to-the-allowed-repositories)), git and the GitHub command line ([D7](#d7--git-and-gh-send-their-traffic-through-the-proxy)), authorship ([D8](#d8--commits-and-pull-requests-come-from-the-apps-bot-with-the-sender-named)), Firecrawl ([D9](#d9--firecrawl-a-sealed-key-and-three-ways-to-reach-it)), limits on a copied placeholder ([D10](#d10--a-copied-placeholder-reaches-one-connector-on-fixed-hosts)), audit and revocation ([D11](#d11--audit-usage-and-revocation)), CLI commands ([D12](#d12--cli-commands-connect-list-and-disconnect)), the agent field ([D13](#d13--an-optional-connectors-field-in-the-agent-file)) and build slices ([D14](#d14--build-slices)). [pass 1]

## Context and scope

[P10.1](../phase-10/PHASE10_P10.1_MODEL_PROXY.md) designs one service that holds model credentials. The agentbase code on GitHub main (HEAD 62848fd, read 2026-12-02) builds it for Claude Code: a proxy process with a per-message placeholder table, a caller check against the running message and session, an in-flight cap, numbers-only usage rows and an audit log. It has one provider profile and no host routing; Codex has no mapping. The agent file schema has a closed list of top-level fields. The CLI has hidden prompts for provider keys and model keys. [pass 1]

[P3.3](../phase-3/PHASE3_P3.3_CREDENTIALS.md) D5 proposed handing the harness a GitHub token as the GitHub CLI's token variable and left git over HTTPS open (B-17). [P9.1](../phase-9/PHASE9_P9.1_MEMBERSHIPS_USERS_ORGS_ACCOUNTS.md) listed a GitHub App as later work and cited Hoplite, which mints a short-lived repository-scoped token per operation outside the sandbox shell. [pass 1]

In scope: the general gateway and its connector model, the GitHub and Firecrawl connectors, personal and org connections, the CLI commands, the agent field, audit and revocation, and build slices. Out of scope: code, other connectors beyond a definition model that allows them, a connector marketplace, user-defined connectors, GitHub Enterprise Server, GitHub webhooks, merging policy, billing for Firecrawl credits, and the OAuth flows of Firecrawl for apps. [pass 1]

## Goals and non-goals

**Goals**

- **G1 —** A sandbox never holds a real GitHub or Firecrawl credential. [pass 1]
- **G2 —** Git and the GitHub command line work in a sandbox, through the proxy, on the repositories an agent is allowed. [pass 1]
- **G3 —** The Firecrawl API, its MCP server and its command line work with a placeholder. [pass 1]
- **G4 —** Personal and org connections follow the Phase 9 rules, and removing a member or a connection ends access on the next request. [pass 1]
- **G5 —** A new connector is a reviewed definition, not a new proxy. [pass 1]
- **G6 —** A copied placeholder reaches one connector on fixed hosts and dies with its turn. [pass 1]

**Non-goals**

- Acting as the person through a stored GitHub user token (named in [D8](#d8--commits-and-pull-requests-come-from-the-apps-bot-with-the-sender-named) as later work). Connectors defined by users or orgs. Webhooks from GitHub. Controlling which branch an agent pushes to (GitHub's branch protection does that). Spend caps for Firecrawl credits. [pass 1]

## Responsibilities and dependencies

| Part | Owns and hides | Caller-visible behavior | Depends on, and why |
|------|----------------|-------------------------|---------------------|
| Gateway router | Which connector a request belongs to, by the host it arrived on | A request on an unknown host is refused | P10.1 service, tunnel hostnames |
| Connector definitions | Hosts, routes, credential kinds, scope and sandbox settings per connector | One table, reviewed in the repository | Repository |
| Connection store | Sealed credentials and settings per person or org | Add, list and remove | Postgres, P3.3 vault |
| Turn resolver (worker) | Picking connections for a turn and writing placeholders | A turn starts with its connectors configured, or fails early with a reason | Connection store, P9.1 rules |
| Caller check | Matching a placeholder to a running turn, its connector and its host | A wrong, expired or revoked placeholder is refused | Postgres |
| Credential applier | Turning a connection into the upstream credential, including minting | The upstream request carries the real credential | Vault key, GitHub App key |
| Relay | Forwarding without reading bodies, rewriting only listed response headers | The client sees the provider's own reply | P10.1 stream relay |
| Audit and usage | Who connected what, which turn used which connection, scalar facts per request | Owners read them | P9.1 audit log, P10.1 usage rows |

## Decisions and rationale

### D1 — One gateway routed by host, and the model proxy is its first connector

The gateway is the P10.1 service plus a router. A request's host picks the connector: the model host as today, then one host per connector. The model proxy's two providers become definitions in the same table (D2). The first slice adds no new service, task or image. [pass 1]

| Option | Gains | Costs |
|--------|-------|-------|
| A. The P10.1 service gains host routing (proposed) | One task, one deploy, one placeholder table, one set of caps and logs | A GitHub App key and the vault key sit in one internet-facing process; git pushes and model streams share its connections |
| B. A second service for connectors | The GitHub App key stays out of the model path | Two tasks, two routes, duplicated placeholder code |
| C. Its own tunnel and connector | Isolation from Rift's connector | More to run; P7.1 Q36 weighs this already |

**Recommendation: A.** The vault key already opens every sealed token in that process, so the App key adds one more secret of the same kind, not a new kind of risk. Split to B later if load or review asks for it. Gate Q83. Hosts are one single-label name per connector under the zone (proposed `agentbase-github.rift.gripe` and `agentbase-firecrawl.rift.gripe`, beside the model host), each added by hand at Cloudflare like P7.1's route (P7.1 B-45). A path prefix on one host cannot serve the GitHub command line, which needs a host of its own (D7). Gate Q84. [pass 1]

### D2 — A connector is a reviewed definition, not code per connector

A definition is one entry in a table in the repository, reviewed like code. It has these parts, so a later connector fills them in rather than writing a proxy. [pass 1]

| Part | What it says | GitHub | Firecrawl |
|------|--------------|--------|-----------|
| Public host | The only host the placeholder works on | the GitHub host above | the Firecrawl host above |
| Upstream hosts | The only hosts the proxy ever calls | the API host and the git host | the API host and the hosted MCP host |
| Routes | Allowed methods and path shapes, with a refusal for anything else | git smart HTTP paths, REST under a version prefix, GraphQL; never the app or installation-token paths | scrape, crawl, map, search, extract and the MCP path |
| Credential kinds | What a connection holds | an installation record (no secret) | an API key (sealed) |
| Applier | How the real credential is made and sent | mint an installation token, send as basic password for git and bearer for the API | send the key as a bearer header |
| Scope | What limits a minted credential | repositories and permission level | none; the key has the team's full access |
| Response rewrites | Headers that carry upstream host names | pagination and redirect headers | none |
| Sandbox setup | Environment and files the turn gets | git and gh settings, author identity | key variable, base address, MCP entry |
| Who may connect | Roles for org and personal connections | P9.1 roles | P9.1 roles |
| Refusal shape | How a refusal looks to that client | HTTP status with a GitHub-style JSON message | HTTP status with a Firecrawl-style message |
| Usage fields | Scalars logged per request | operation class, repository name, status, bytes | route, status, bytes |

**Recommendation:** definitions are code-reviewed entries and nothing else. No user or org may add a host, because a definition names where credentials are sent. Gate Q85. [pass 1]

### D3 — One placeholder per turn and connector, bound to its host

P10.1 D3 gives each turn one placeholder with a recognizable prefix, stored as a hash, valid while its message and session run. This phase keeps that rule and adds a connector. The worker creates one placeholder for each connector the turn uses. It records the connector, the chosen connection and the host it is bound to, and the proxy accepts it only on that host. A copied GitHub placeholder cannot spend Firecrawl credits, and the reverse. The prefix differs from the model placeholder's so a scrubber and a reader can tell them apart. [pass 1]

| Option | Gains | Costs |
|--------|-------|-------|
| A. One per turn per connector, host-bound (proposed) | Narrow; each is checked on one host | More rows per turn |
| B. One per turn for all connectors | One value to carry | A leak opens every connector the turn has |
| C. Reuse the model placeholder | No new table | Mixes model and tool access |

**Recommendation: A.** The placeholder table of P10.1 gains a connector column and a host column; the model placeholder becomes the connector row for the model host. Gate Q86. [pass 1]

### D4 — Personal and org connections follow the Phase 9 rules

A connection belongs to one person or one org. A personal connection is made by any member for themselves. An org connection is made by an owner or admin and may be used by any member's session in that org. Both are sealed with the vault when they hold a secret. [pass 1]

| Case | Personal connection | Org connection |
|------|---------------------|----------------|
| Sender's own session in their personal sandbox | allowed | allowed |
| A shared sandbox | refused | allowed |
| Another person's session or sandbox | refused | allowed in that org's sessions |
| Who adds or removes it | the person | an owner or admin |
| Member removed or leaves | stops working in that org at once; it stays the person's own | not affected |

This is P9.1 D5 applied to tools: nothing personal enters a machine another person can reach. For GitHub the choice is per repository owner: a request for a repository owned by account X uses the first connection that covers that repository, the sender's personal one before the org's, within the turn's allowed repositories. For Firecrawl the order is the sender's personal key, then the org key, then a clear failure at turn start, like P9.1 D3. An unattended run uses the org connection only unless P9.1 D7's run-as person says otherwise. [pass 1]

**Recommendation:** the table above. Gate Q87 for the sandbox rule and the order, and Q88 for who may add org connections. [pass 1]

### D5 — GitHub connect: device authorization, then the installations the person can reach

One agentbase GitHub App is registered once by the operator (B-86). The connect command starts GitHub's device flow, run by the API service, so no GitHub user token ever reaches the person's machine. The CLI shows the short code and GitHub's address. The person authorizes the app there. The service then lists the installations of the app that this person can access, and the repositories of each one they can access ([installations and repositories the user token can reach](https://docs.github.com/en/rest/apps/installations)). If none exists, the CLI prints the app's install address and waits. The person picks an installation and a subset of its repositories. The service records the installation id, the account it is on, the GitHub user id of the person (durable, unlike a login) and the chosen repository ids. It then discards the user token. [pass 1]

Why not a redirect to a setup address: GitHub warns that the installation id in that redirect can be spoofed and says to generate a user token for the person and check that the installation belongs to them ([setup URL](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/about-the-setup-url)). The device flow does exactly that check without a callback address, needs only the app's client id, and suits a command line ([device flow](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app)). [S for the sources, I for the choice]

| Option | Gains | Costs |
|--------|-------|-------|
| A. Device flow run by the API, list the installations, discard the user token (proposed) | No callback route or state handling; the token never leaves the control plane; nothing extra to store | The person copies a short code; the user token is not kept, so acting as the person needs a later flow (D8) |
| B. Web flow with setup and callback addresses and a state value | One click | A public callback route; the spoofed-id check still needs a user token; more surface |
| C. Device flow, keep the user token and refresh it | Enables acting as the person now | Stores a second secret per person that expires in eight hours and rotates on every refresh ([refresh](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/refreshing-user-access-tokens)) |

**Recommendation: A.** For an org connection the same flow runs, and an owner or admin attaches an installation that is on the org's GitHub account, or on any account they choose. Installing an app on a GitHub organization needs that organization's owner or an approval request, which is GitHub's rule, not ours. Gate Q89. The app's visibility, the permissions it asks for, and whether its user tokens expire are settings at registration: proposed public ("any account"), expiring user tokens on, and device flow on. Gate Q90. [pass 1]

The app asks for the least that a coding agent needs: contents (read and write, which git over HTTP requires, per [choosing permissions](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/choosing-permissions-for-a-github-app)), pull requests (read and write), issues (read and write) and the mandatory metadata (read). It does not ask for workflows, so an agent cannot change `.github/workflows` files; GitHub names that as a separate permission. Gate Q91. [S for the sources, I for the list]

### D6 — GitHub: an installation token per turn, limited to the allowed repositories

The proxy holds the app's private key and mints tokens; no other part does. For a turn it signs a short-lived app token and asks GitHub for an installation token for the turn's installation, naming the repositories and the permissions. GitHub documents the call: the token expires after one hour, can name up to 500 repositories, and cannot exceed what the installation was granted ([generating an installation access token](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app)). The proxy keeps the token in memory only, keyed by installation, repository set and permissions, reuses it for the turn's requests, and mints a new one before it ages out. It is never written to the database or a log. At turn end the proxy asks GitHub to revoke the token as a best effort ([revoke](https://docs.github.com/en/rest/apps/installations)); revocation of the newer stateless token format is unverified (B-87). [S, I]

Three layers limit the repositories, and the token carries the intersection. First, the repositories chosen when the connection was made. Second, the agent file's list for this agent (D13). Third, the turn's own allowed set after the sandbox rule (D4). A request for a repository outside the set fails at GitHub with the usual not-found answer, so the limit does not depend on the proxy parsing paths. The access level comes from the agent file: read maps to read on contents, pull requests and issues; write maps to write on those. Gate Q94 for the layers and Q95 for branches: the proxy cannot restrict a push to one branch without reading the push body, which L4 forbids, so the proposal relies on GitHub's branch protection and rulesets on the default branch. [pass 1]

| Option | Gains | Costs |
|--------|-------|-------|
| A. Mint per turn and reuse in memory (proposed) | Few calls to GitHub; one-hour life covers most turns | A restart re-mints on the next request |
| B. Mint per request | Smallest window | Many calls; GitHub rate limits apply to the app |
| C. Mint at turn start and put it in the sandbox | Simplest | The real token is in the sandbox: rejected (G1) |

**Recommendation: A.** The proxy's stateless design needs no shared cache: any task can mint for any turn. [pass 1]

### D7 — Git and gh send their traffic through the proxy

Git talks to a remote over HTTP with a small set of requests: a reference listing for a named service, then a post to the fetch service or the push service ([HTTP protocol](https://git-scm.com/docs/http-protocol)). GitHub accepts an installation token as the password with the user name `x-access-token` ([docs](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-as-a-github-app-installation)). The proxy sits in front: it accepts a basic password that is a placeholder, swaps in the installation token, and forwards to GitHub's git host. [S]

For each turn the worker gives the sandbox, as environment only (nothing on disk):

- Git settings through the environment pairs that Git reads as runtime configuration ([GIT_CONFIG_COUNT](https://git-scm.com/docs/git-config)): a rewrite so any address starting with GitHub's own is replaced by the proxy host (`url.<base>.insteadOf`), an extra authorization header for the proxy host, and a switch that stops git from prompting. [S for the keys, I for use]
- The GitHub command line's settings: its host variable set to the proxy host and its enterprise token variable set to the placeholder. The command line treats any host other than GitHub's own, a `ghe.com` host or a local test host as an Enterprise Server host, reads the token for it from the enterprise variable, and builds REST addresses as the host plus `/api/v3/` and the GraphQL address as the host plus `/api/graphql` ([environment manual](https://cli.github.com/manual/gh_help_environment), [host code](https://github.com/cli/cli/blob/trunk/internal/ghinstance/host.go)). So the proxy answers on those paths and maps them to GitHub's API host. [S]
- The author and committer name and email for D8, and nothing secret beyond the placeholder.

Three rules keep the credential in the proxy. The proxy never follows a redirect itself; it returns it to the client, after rewriting headers that name GitHub's own hosts (pagination links and redirect locations) to the proxy host, so the client never sends the placeholder to GitHub and the proxy never sends the token anywhere else. Request paths that name the app or installation-token endpoints are refused, so a sandbox cannot mint or revoke tokens. The proxy streams push and fetch bodies without reading them and passes git's protocol headers unchanged. [I]

What is not verified is whether the GitHub command line works end to end against such a host (version checks, feature detection, links in pages), whether git handles large chunked pushes through the tunnel within its request-size limit, and which response headers and fields carry upstream addresses a client follows (B-82, B-83, B-84). [G]

**Recommendation:** the settings above, built and tested against the command line and git versions in the base image in slice 2. This replaces the proposal of P3.3 D5 and answers its B-17. [pass 1]

### D8 — Commits and pull requests come from the app's bot, with the sender named

An installation token acts as the app, so pushes, pull requests and comments show the app's bot as their actor ([authenticating as an installation](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-as-a-github-app-installation)). A commit's author is whatever the harness's git configuration says, independent of the token. A user access token instead acts as the person, limited to what both the person and the app may do ([user access tokens](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app)), and GitHub advises that an app acting for a user should use one. [S]

| Option | Gains | Costs |
|--------|-------|-------|
| A. Author and committer are the app's bot; the commit message names the sender in a trailer (proposed) | Honest about who did what; no stored user token; works with org connections | The sender is not the GitHub actor, so a review rule that wants a human author may object |
| B. A user token acts as the person | Real attribution; the person's own access limit applies | Stores a per-person secret that expires in eight hours and rotates; a user token can be limited to one repository only ([repository parameter](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app)), so a list needs the proxy to parse paths, and GraphQL cannot be parsed |
| C. Bot pushes, the person's noreply address is the author | Commits appear under the person | Claims authorship the person did not write |

**Recommendation: A for the first release, B as later work for personal connections.** The bot's commit address is the numeric id of its user plus the app name in brackets at GitHub's noreply domain, and the proxy-side setup reads that id from GitHub once per app; this format is documented by users of GitHub Apps, not by GitHub's own pages (B-89). Commits made with git are not signed, so a repository that requires signed commits will refuse them (B-89). Gate Q92. [pass 1]

### D9 — Firecrawl: a sealed key and three ways to reach it

Firecrawl's API base address is its cloud host, and every request carries the key as a bearer header; a few scrape and search routes work with no key, and an empty bearer is rejected ([API introduction](https://docs.firecrawl.dev/api-reference/introduction), [authentication](https://docs.firecrawl.dev/authentication)). A key has full access to the team that owns it, so the proxy's limits are routes and hosts, not scope. [S]

The CLI adds the key with a hidden prompt, like P8.1, and seals it per person or per org. For a turn the worker gives the sandbox the placeholder in the key variable, and a base address on the Firecrawl host of D1. Three clients take that, according to the sources read at their main branches: the JavaScript SDK takes an `apiUrl` option or the `FIRECRAWL_API_URL` variable; the Python SDK takes an `api_url` argument and reads only the key from the environment, so agent code must pass the address; the Firecrawl command line takes `--api-url` or `FIRECRAWL_API_URL`, documented for self-hosted use ([CLI](https://docs.firecrawl.dev/sdks/cli), [JavaScript client](https://github.com/firecrawl/firecrawl/blob/main/apps/js-sdk/firecrawl/src/v2/client.ts), [Python client](https://github.com/firecrawl/firecrawl/blob/main/apps/python-sdk/firecrawl/client.py)). The hosted MCP server is an HTTP endpoint with a bearer header in the client's config ([MCP keys](https://docs.firecrawl.dev/mcp-server/keyless)), and both Claude Code and Codex take a header or a bearer variable for such a server ([Codex config](https://learn.chatgpt.com/docs/config-file/config-reference), [Claude Code MCP](https://code.claude.com/docs/en/mcp)). The worker adds an MCP entry that points at the proxy host with a bearer header from the placeholder variable, merged at turn start and not stored in the agent version. [S for the sources, I for the wiring]

| Option | Gains | Costs |
|--------|-------|-------|
| A. Proxy host for the API, the command line and the MCP entry; the proxy forwards to the cloud API and hosted MCP hosts (proposed) | One placeholder covers all three; the key never enters the sandbox | The MCP transport (sessions, event streams) must pass unchanged (B-90); SDK versions in the image must honor the base address |
| B. API through the proxy; MCP as the local stdio server with the placeholder as its key and the proxy host as its API | The local server is Firecrawl's own supported mode with a custom API address | Runs a Node package in the sandbox; some tools differ in local mode |
| C. The real key in the sandbox | Simplest | Rejected (G1) |

**Recommendation: A, with B as the fallback if B-90 fails.** Firecrawl has an official way for users to connect their own accounts to an app, with OAuth tokens that act like keys ([OAuth for apps](https://docs.firecrawl.dev/authentication)); it is out of scope here and noted as a later option. Whether Firecrawl's terms allow a service to hold a customer's key and call for them is not read (B-91). Gate Q96 for the order of keys and Q97 for the MCP entry. [pass 1]

### D10 — A copied placeholder reaches one connector on fixed hosts

This is the answer to P10.1 Q80 for tools. A placeholder is a bearer secret for the length of a turn, and another process in a shared sandbox can read it. These limits apply together. [pass 1]

- The placeholder works only on its connector's public host and only for that connector's routes. [pass 1]
- The proxy calls only the definition's upstream hosts and never follows a redirect, so a crafted address cannot send the real credential elsewhere. It rejects absolute-form targets, doubled slashes and dot segments before routing. [pass 1]
- For GitHub the minted token is already limited to the turn's repositories and permissions at GitHub, so a copy cannot reach other repositories. [pass 1]
- For Firecrawl nothing limits the key's scope, so a copy can spend credits until the turn ends. The per-credential in-flight cap and the per-request ceiling bound the rate. [pass 1]
- The placeholder dies when its message ends or its session stops, and a removed member's personal connections stop at once (D4). [pass 1]
- P10.1's option of pinning a placeholder to the first source address that uses it applies unchanged, and its blockers on provider addresses (P10.1 B-78) apply to the two new hosts. [pass 1]

**Recommendation:** all of these. A shared sandbox that must not expose a placeholder to teammates has one more option, which is to use only org connections and accept that any member's agent shares them. [pass 1]

### D11 — Audit, usage and revocation

Every change to a connection writes a line to the audit log of P9.1 D8: who added or removed it, the connector, whether it is personal or org, and for GitHub the account and the count of repositories, never a repository's contents and never a secret. Each turn writes one line naming the connections it used and their scope kind, as `turn.paid_by` does for models. Each proxied request writes one row of numbers: connector, operation class, status, time to first byte, total time and bytes. For GitHub the class is one of fetch, push, API read, API write and GraphQL, and the repository's full name is added where the path names one. Nothing else is stored: no body, no header value and no token. Gate Q98. [pass 1]

| Event | What happens |
|-------|--------------|
| Turn end, session stop | The turn's placeholders stop working (P10.1 D8); the proxy asks GitHub to revoke the minted token |
| Member removed or leaves | Their personal connections stop working in that org on the next request (D4); org connections are unaffected |
| Connection removed | The next request fails with a plain reason; a running turn fails its next call |
| GitHub installation removed or suspended at GitHub | The next mint fails; the connection is marked broken with the reason, and the owner sees it in the list |
| Firecrawl key rejected by Firecrawl | The response passes through unchanged; the connection is marked broken after repeated rejection |
| Operator removes a connector | Its definition is deleted; its placeholders are refused |

The `disconnect` command removes the record and the sealed value. For GitHub it does not uninstall the app, which only the account's owner can do at GitHub; it prints the address where they can. Gate Q99. [pass 1]

### D12 — CLI commands: connect, list and disconnect

The CLI table gains three commands, matching the style of P4.1 and P8.1. [pass 1]

| Command | What it does |
|---------|--------------|
| `connect` with a connector name | For GitHub it runs D5 (code, authorize, pick the installation and repositories). For Firecrawl it prompts for the key, hidden, and fails without a terminal as the provider command does. A flag chooses an org connection instead of a personal one; the role check of D4 applies |
| `connect list` | Lists the person's personal connections and the org's, with connector, scope, account or label, repository count, creation time and a broken marker. It never shows a secret |
| `disconnect` with a connector name | Removes the connection; flags choose personal or org and, for GitHub, one account |

Failures name the rule, such as the role needed or the connector's missing connection. [pass 1]

### D13 — An optional connectors field in the agent file

The agent file's top-level fields are a closed list, so a new one revises P1.1 as a proposal. The field is optional. When it is absent the agent gets no connector. When it is present, each entry names a connector. For GitHub an entry lists repositories as owner and name, or one wildcard that means every repository of the chosen connections, and an access level of read or write. For Firecrawl an entry has no settings, or says whether to add the MCP entry. A listed connector is required: if no usable connection exists, the turn fails before any sandbox is created, with a reason and the command to fix it, as P3.3 D4 does for models. The field names connectors and scope only, never a secret, and the secret scan of the agent file keeps rejecting values that look like credentials. [pass 1]

| Option | Gains | Costs |
|--------|-------|-------|
| A. Absent means none; listed means required (proposed) | Least privilege; the agent file says what the agent may touch | A person must add the field before git works |
| B. Absent means every connection the sender has | Works at once | An agent edited by an org admin gets a member's repositories without anyone listing them |
| C. Listed means optional | A missing connector does not stop the turn | The agent fails mid-turn in a confusing place |

**Recommendation: A.** Gate Q93. [pass 1]

### D14 — Build slices

Each slice ships alone and leaves the system working. P10.1 slices 1 to 3 come first. [pass 1]

| Slice | Contents | Result |
|-------|----------|--------|
| 1 | Host routing and the definition table in the P10.1 service; the model providers moved into definitions with no change in behavior; the placeholder table's connector and host columns; the connection store and audit lines | The gateway exists and the model proxy runs on it |
| 2 | Firecrawl: the hidden-prompt command, the sealed key, the proxy's key swap, the sandbox variables, the list and disconnect commands; tests with the JavaScript SDK, the command line and the hosted MCP (B-90) | An agent reads the web with no key in the sandbox |
| 3 | GitHub, read-only: the app registered, the device flow connect, installation records, token minting, git fetch and the API read routes, the gh settings (B-82 to B-84); the agent field (D13) | An agent clones and reads pull requests through the proxy |
| 4 | GitHub, write: push, pull requests, issues; bot authorship and the sender trailer; token revoke at turn end | An agent pushes a branch and opens a pull request |
| 5 | Org connections and the shared-sandbox rule (needs P9.1 slices 2 and 4 and P5.1) | Shared sandboxes use org connections only |
| 6 | Later: acting as the person with a stored user token; a third connector from the same table | Real attribution; more connectors |

**Recommendation:** this order, with Firecrawl before GitHub because its definition is the smallest and proves the host routing. Gate Q100. [pass 1]

## Invariants

- **L1 —** A sandbox never receives a real connector credential, a GitHub installation token or the app's private key. [pass 1]
- **L2 —** A placeholder is accepted only on its connector's host, for that connector's routes, while its message and session run. [pass 1]
- **L3 —** The proxy calls only a definition's upstream hosts and never follows a redirect. [pass 1]
- **L4 —** The proxy forwards request and response bodies unchanged and rewrites only headers the definition lists. [pass 1]
- **L5 —** A minted GitHub token is limited to the turn's repositories and permissions, held in memory, and never stored or logged. [pass 1]
- **L6 —** A personal connection is used only for its owner, never in a shared sandbox. [pass 1]
- **L7 —** No secret value is written to the audit log, a usage row, an event or an error. [pass 1]
- **L8 —** Only an owner or admin changes an org connection. [pass 1]

## Unresolved questions and blockers

| Id | Assumption or unknown | Source or evidence gap | Affected decision / blocked work | Resolution needed |
|----|-----------------------|------------------------|----------------------------------|-------------------|
| Q83 | The P10.1 service gains host routing (proposed); or a second service for connectors; or its own tunnel | The App key and vault key would share one process; P7.1 Q36 weighs the shared connector | D1, D14 | Owner gate: A same service; B second service; C own tunnel |
| Q84 | One single-label host per connector under the zone (proposed): GitHub and Firecrawl beside the model host; or a path prefix on one host; or deeper names | The GitHub command line needs a host of its own (D7); deeper names need an advanced certificate (P7.1 note) | D1, D7 | Owner gate: A host per connector; B path prefix, no gh; C deeper names |
| Q85 | Definitions are reviewed entries in the repository; no user or org adds one (proposed); or orgs may define connectors | A definition names where credentials are sent | D2 | Owner gate: A reviewed only; B org-defined |
| Q86 | One placeholder per turn per connector, bound to its host (proposed); or one per turn for all; or reuse the model placeholder | A leak should open one connector | D3 | Owner gate: A per connector; B one per turn; C reuse |
| Q87 | A personal connection works only in its owner's sessions and never in a shared sandbox; the order is personal then org (proposed); or org only | P9.1 D5 and D3 applied to tools | D4 | Owner gate: A this rule; B org only; C other order |
| Q88 | An owner or admin adds and removes org connections (proposed); or any member | An org connection is shared by every member's session | D4 | Owner gate: A owner or admin; B any member |
| Q89 | GitHub connect uses the device flow run by the API and discards the user token (proposed); or a web flow with setup and callback routes; or keep the user token | GitHub warns the installation id in the setup redirect can be spoofed | D5 | Owner gate: A device, discard; B web flow; C device, keep |
| Q90 | The app is public, with expiring user tokens and device flow on (proposed); or private to the operator's account | A private app can be installed only on the operator's own account | D5 | Owner gate: A public; B private |
| Q91 | The app asks for contents, pull requests and issues (read and write) and metadata (read), and not workflows (proposed); or add workflows, checks or actions | GitHub makes workflow files a separate permission | D5 | Owner gate: A this set; B add workflows; C add checks and actions |
| Q92 | Commits and pull requests come from the app's bot, with the sender in a message trailer (proposed); or a stored user token acts as the person; or the person's address as author | A user token expires in eight hours and rotates; a user token can name one repository only | D8 | Owner gate: A bot with trailer; B user token; C person as author |
| Q93 | The agent file's connectors field is optional; absent means none; listed means required (proposed); or absent means all of the sender's connections | An admin-edited agent should not gain a member's repositories silently | D13 | Owner gate: A this; B absent means all; C listed means optional |
| Q94 | The token's repositories are the intersection of the connection's chosen repositories, the agent's list and the turn's allowed set; one wildcard in the agent file means all of the connection's (proposed) | GitHub limits the token itself, so the proxy need not parse paths | D6 | Owner gate: A intersection; B connection only |
| Q95 | The proxy does not restrict which branch is pushed; branch protection at GitHub does (proposed); or the proxy reads push bodies to block the default branch | Reading push bodies breaks L4 | D6 | Owner gate: A rely on GitHub; B proxy blocks |
| Q96 | Firecrawl: the sender's personal key, then the org's key, then fail; shared sandboxes use the org key only (proposed); or org key only | P9.1 D3 applied to tools | D9 | Owner gate: A personal then org; B org only |
| Q97 | The worker adds the hosted MCP entry when an agent lists Firecrawl (proposed); or the agent file writes it | An MCP entry in the agent file would carry a header | D9 | Owner gate: A worker adds; B agent file |
| Q98 | Usage rows carry the repository's full name for git and API calls that name one (proposed); or no repository names | A name is useful for audit and is content metadata | D11 | Owner gate: A with names; B without |
| Q99 | The disconnect command removes the record and prints the uninstall address, and does not uninstall the app (proposed); or it uninstalls through the API | Only the account's owner may uninstall; an uninstall affects other uses of the installation | D11 | Owner gate: A forget and print; B uninstall |
| Q100 | Build in the order of D14, Firecrawl before GitHub (proposed); or GitHub first | Firecrawl's definition is the smallest | D14 | Owner gate: A this order; B GitHub first; C other |
| B-82 | Whether the GitHub command line works end to end against the proxy host as an Enterprise Server host: version and feature checks, repository detection from a rewritten remote, pagination, `gh api` and GraphQL | The environment manual and the host code were read; no run | D7 | A test with the command line version in the base image |
| B-83 | Whether git handles clone, fetch and large or chunked pushes through the proxy and the tunnel, with the rewrite and the extra header, including protocol version headers and redirects, and what the zone's request-size limit is for the plan | The HTTP protocol and config pages were read; Cloudflare's per-plan request body limit was not found on the connection limits page | D7, D14 | A push test through the hostname; the zone's plan limits |
| B-84 | Which response headers and body fields carry GitHub host addresses that a client follows or stores, and whether header rewriting alone is enough | Not read in code or tested | D7 | A test run of the command line and git, with a capture of the addresses followed |
| B-85 | Whether the tunnel passes the original host to the origin so host routing works, and whether Gabriel can add two more hostname routes and certificates by hand | P7.1 B-45 and Q37; not tested | D1 | The dashboard step by Gabriel and one test request |
| B-86 | The App's registration: its slug, its permissions, device flow on, expiring user tokens on, who owns it; and whether an org owner's approval is needed to attach an org installation | GitHub documents each setting; nothing is registered | D5, Q89 to Q91 | The operator registers the app; a trial install |
| B-87 | Whether revoking a stateless installation token works at once, and whether its length and format break any client or header limit | GitHub's page says new tokens use a stateless format and may not be 40 characters long; revocation of that format was not read | D6 | A test with the registered app |
| B-88 | Acting as the person later: how the control plane keeps a user token and its single-use refresh token without a race, and how an organization's single sign-on rule affects it | GitHub says a used refresh token stops working and that single sign-on may need an active session | D8, Q92 | Design in a later phase; GitHub's single sign-on page |
| B-89 | How a bot-authored commit appears: the address format built from the bot's user id, unsigned commits against a signed-commit rule, and whether the trailer is accepted by review rules | The bot address format comes from users' posts, not GitHub's own pages | D8, Q92 | A trial commit and push on a test repository |
| B-90 | Whether the hosted Firecrawl MCP server works through the proxy: session headers, event streams and long calls; and whether the SDK, command line and MCP versions in the image honor the base address | Sources read at main branches; Python SDK reads only the key from the environment | D9 | A test with each client |
| B-91 | Whether Firecrawl's terms allow a service to hold a customer's key and call for them, and what a copied key can spend | Terms not read; a key has the team's full access | D9, D10 | Firecrawl's terms or a written answer |
| B-92 | GitHub's rate limits for the app's installations with many parallel turns, and whether GitHub's terms for apps have a rule for automated agents | The rate limit page names primary and secondary limits without numbers read | D6 | The limits pages and a measurement |
| B-93 | Whether each sandbox provider's network lets the sandbox reach the two new hosts, and whether Claude Code and Codex tools use them | Extends P10.1 B-78; provider network policies not read | D7, D9 | Per-provider egress check |
| B-94 | What a process in a shared sandbox can read: the placeholder appears in git's configuration listing and in the environment | The configuration environment pairs are visible to processes of the same user | D7, D10 | A check on one provider; the pin of P10.1 Q80 |

## Relevant cross-cutting concerns

**Security.** The proxy now holds the vault key and the App's private key, which GitHub says grants access to every account the app is installed on, and advises keeping in a key vault and making sign-only; this design keeps it in Secrets Manager read by the one task, and a sign-only vault is a later hardening. A placeholder is a bearer secret for a turn; D10 states its limits. **Privacy.** Code and pages pass through the edge and the proxy in transit; usage rows hold names and numbers, never content (L7). **Terms.** GitHub Apps and Firecrawl keys are not plan tokens, so the Q14 question of P3.3 does not apply, but Firecrawl's and GitHub's terms for a service holding a customer's key or installation are unread (B-91, B-92). **Availability.** One service carries models and tools; a restart cuts streams and pushes (P10.1 B-81). **Compatibility.** Git, the GitHub command line and Firecrawl's clients change by release; each is pinned in the base image and tested (B-82, B-90). **Cost.** No new service in the first slices; GitHub calls and Firecrawl credits are the owner's. **Operations.** Two more hostnames and routes by hand (B-85); registering the app by the operator (B-86). [pass 1]

## Changelog

| Pass | Date | Status | Ids | Change | Rejected | Picked by |
|------|------|--------|-----|--------|----------|-----------|
| 1 | 2026-12-02 | draft | G1–G6, D1–D14, L1–L8, Q83–Q100, B-82–B-94 | New phase: the connector proxy. Extends the P10.1 model proxy into a host-routed gateway with a connector definition model; first connectors GitHub (App, installation tokens, git and gh through the proxy) and Firecrawl (sealed key, API, command line and MCP). Replaces P3.3 D5 and answers its B-17 as proposals; proposes one optional agent field; edits no earlier spec | D1: a second service in the first slice, which duplicates the placeholder code. D2: user- or org-defined connectors, which let a definition name where credentials go. D3: one placeholder for all connectors, which opens every one on a leak. D5: a web flow with setup and callback routes, because the setup redirect's installation id can be spoofed. D6: minting per request, which spends GitHub's rate limit, and putting the minted token in the sandbox, which breaks G1. D8: a stored user token in the first release, which adds a rotating secret; the person's address as author, which claims authorship. D9: the real key in the sandbox. D13: absent meaning all connections | owner, t518u (connector proxy; GitHub and Firecrawl first); the options, numbers and slice order in D1–D14 proposed by designer, not reviewed |
| 2 | 2026-12-02 | implemented | D1–D14 (slices 1–5), Q83–Q100 as proposed, B-82–B-94 open | Built: host routing and the connector table in `src/proxy/` (`proxy.ts`, `gateway.ts`) and `src/connectors/`; the `connections` table, placeholders with connector, connection and scope, and `connector_usage`; Firecrawl and GitHub (device flow, installation tokens minted per scope, git and REST and GraphQL routes, address rewrites, bot authorship env); the agent file field `connectors`; `connect`, `connect list` and `disconnect`; org connections and the shared-sandbox rule. Not built: turn-end revocation of minted GitHub tokens (D6), the hosted Firecrawl MCP entry (D9, Q97), the sender trailer on commits (D8, the harness side), waiting for an installation in the device flow (D5), the uninstall address on disconnect (D11), several GitHub installations in one turn (D4), and slice 6. Model placeholders no longer have a `provider` column: a placeholder minted before the migration is dropped, so a turn in flight at deploy time fails its next model call. | Proposed alternatives in Q83–Q100 are not implemented; the gates still choose | owner, t518u; implemented as proposed by the agent |
