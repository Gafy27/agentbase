# P10.1 Model proxy: sandboxes hold a placeholder, the control plane holds the credential

Status: draft (architecture pass 1, 2026-12-02). Not reviewed. No D is BINDING. Gates Q70–Q82 open. Blockers B-72–B-81 open.
Realizes: [P3.3](../phase-3/PHASE3_P3.3_CREDENTIALS.md) D3 (the model proxy idea, written there but never designed or built) and answers [P7.1](../phase-7/PHASE7_P7.1_ECS_DEPLOYMENT_BEHIND_RIFT_TUNNEL.md) B-50 (where the proxy runs and how sandboxes reach it). It edits none of them.
Unblocks: [P9.1](../phase-9/PHASE9_P9.1_MEMBERSHIPS_USERS_ORGS_ACCOUNTS.md) B-62 and the rule in D5 (a shared sandbox accepts a personal login only after the proxy exists), the matching shared-sandbox rules of [P5.1](../phase-5/PHASE5_P5.1_SHARED_SANDBOXES.md), and the removal of the command-line token stand-in in `src/worker/turn.ts`.
Depends on: [P9.1](../phase-9/PHASE9_P9.1_MEMBERSHIPS_USERS_ORGS_ACCOUNTS.md) D3 (which credential pays) and Q63 (the concurrency cap), [P3.3](../phase-3/PHASE3_P3.3_CREDENTIALS.md) for the vault, [P2.1](../phase-2/PHASE2_P2.1_TURN_WORKER.md) for turns, [P8.1](../phase-8/PHASE8_P8.1_SANDBOX_PROVIDER_CONNECTIONS.md) for the sealed-key path.
Research: [OpenComputer's model proxy](indexing/OPENCOMPUTER_MODELPROXY.md), [Claude Code gateway settings](indexing/CLAUDE_CODE_GATEWAY_SETTINGS.md), [Codex providers and the ChatGPT login](indexing/CODEX_PROVIDER_AND_CHATGPT_LOGIN.md), [the edge and placement](indexing/PROXY_EDGE_AND_PLACEMENT.md), [what the code does today](indexing/CURRENT_CODE_STATE.md), and the terms note of Phase 9, [Claude subscription terms risk](../phase-9/indexing/CLAUDE_SUBSCRIPTION_TERMS_RISK.md).

**Build order (owner decision, 2026-12-02, t513u and t515u):** P10.1 is built first, before the P9.1 slices and before the P5.1 rules that let a shared sandbox take a personal login. The owner chose this order; the designer did not propose it. [pass 1]

## Design explained

Today the worker opens a member's Claude token and writes it into the command line of the run, so anything else on that machine can read it. The code calls this a stand-in. This phase replaces it. The sandbox no longer receives a credential. It receives a placeholder and the address of a small service, the model proxy. The harness (Claude Code or Codex) sends its model requests to that address as if it were the provider. The proxy checks the placeholder, finds whose credential should pay, opens the real one from the vault, and forwards the request to Anthropic or OpenAI. The answer streams back as it arrives. [pass 1]

Take Dana. She sends a message. The worker decides at the start of the turn that her own subscription pays (P9.1 D3) and creates a placeholder tied to that one turn. It starts Claude Code in the sandbox with two environment settings: the proxy's address instead of Anthropic's, and the placeholder where the token would go. Claude Code sends its first model request to the proxy with the placeholder in the header. The proxy looks the placeholder up, sees it belongs to Dana's running turn, opens her sealed token, replaces the header, and forwards the request. The reply streams to Claude Code event by event. When the turn ends, or Dana stops the session, or an admin removes her, the placeholder stops working at once. The sandbox never held her token, so a copy left in a file or a process list is worthless a moment later. [pass 1]

The design makes thirteen choices: where the proxy runs ([D1](#d1--the-proxy-is-its-own-small-service-on-the-same-tunnel)), whether to build or adopt one ([D2](#d2--a-small-proxy-built-in-the-agentbase-repository)), how a caller proves who it is ([D3](#d3--a-per-turn-placeholder-is-the-callers-identity)), how the credential is chosen and opened ([D4](#d4--the-worker-chooses-the-credential-the-proxy-opens-it)), the Anthropic side ([D5](#d5--the-anthropic-side-api-keys-and-subscription-tokens)), the OpenAI side ([D6](#d6--the-openai-side-api-key-first-the-chatgpt-login-later)), streaming and the edge ([D7](#d7--streaming-passes-through-unchanged)), the life of a placeholder ([D8](#d8--mint-expire-and-revoke)), limits ([D9](#d9--limits-per-credential)), logging ([D10](#d10--log-numbers-only)), the terms gate ([D11](#d11--subscription-routing-is-off-until-the-owner-turns-it-on-per-person)) and what it removes and unblocks ([D12](#d12--what-it-removes-and-what-it-unblocks)). The last choice is the build slices ([D13](#d13--build-slices)). [pass 1]

## Context and scope

[P3.3](../phase-3/PHASE3_P3.3_CREDENTIALS.md) D3 already says a model proxy holds the real credential and the sandbox sees a placeholder, and names OpenComputer's `oc-modelproxy` as the working example. It stops there: no process, route, identity rule or Codex mapping was designed. [P7.1](../phase-7/PHASE7_P7.1_ECS_DEPLOYMENT_BEHIND_RIFT_TUNNEL.md) B-50 asks where the proxy lives and how provider sandboxes, which sit outside the VPC, reach it. [P9.1](../phase-9/PHASE9_P9.1_MEMBERSHIPS_USERS_ORGS_ACCOUNTS.md) B-62 records that the stand-in is readable on a shared machine. [pass 1]

The code on GitHub main (HEAD 4fedbf1, unchanged after a fresh read-only fetch on 2026-12-02) maps the Claude harness to the variable `CLAUDE_CODE_OAUTH_TOKEN` and gives Codex no mapping, so Codex turns fail with a stated reason. The worker opens the sealed token with the vault and puts it in the run's command line. Org API keys for models do not exist yet; P9.1 D3 adds them. [pass 1]

In scope: the proxy's place, identity rule, credential lookup, the two providers' routes and settings, streaming, the life of a placeholder, limits, logging, the terms gate, and the build order. Out of scope: code, billing and spend caps, a third-party gateway product, other providers such as OpenRouter or Bedrock, caching or rewriting of prompts, content filtering, a web interface, and the Claude apps gateway. [pass 1]

## Goals and non-goals

**Goals**

- **G1 —** A sandbox never holds a real provider credential for a run. [pass 1]
- **G2 —** Claude Code and Codex both work through the proxy, with an API key or a personal login. [pass 1]
- **G3 —** A model stream passes through with no buffering and no change. [pass 1]
- **G4 —** Stopping a session or removing a member ends their model access in the next request. [pass 1]
- **G5 —** The proxy records numbers about use and never content or credentials. [pass 1]

**Non-goals**

- Caching, prompt rewriting, model routing between providers, content moderation. A proxy for the user's own tools outside agentbase sandboxes. Offering the subscription path to customers (P3.3 Q14 gates it, and [D11](#d11--subscription-routing-is-off-until-the-owner-turns-it-on-per-person) keeps it off). Spend caps and billing. [pass 1]

## Responsibilities and dependencies

| Part | Owns and hides | Caller-visible behavior | Depends on, and why |
|------|----------------|-------------------------|---------------------|
| Placeholder service (in the worker's turn start) | Creating, hashing and expiring placeholders | A turn starts with one placeholder and one proxy address | Postgres for placeholder records |
| Caller check | Matching a placeholder to a running turn, its provider and its pinned credential | An unknown, expired or revoked placeholder is refused with a provider-shaped error | Postgres |
| Credential opener | Opening the pinned credential and refreshing a ChatGPT login | The upstream request carries the real credential | Vault key, P3.3 vault, P8.1 sealed-key path |
| Route table | The allowed paths, methods and headers per provider | Any other path is refused | Provider documents |
| Stream relay | Forwarding the request and the response without reading either | The harness sees the provider's own events | The runtime's HTTP and stream support |
| Limits | Per-credential in-flight counts and the request ceiling | A refused request carries a retry hint | Memory (one task) or Postgres (more) |
| Usage log | Scalar facts per request | Owners read usage by turn, person and credential kind | Postgres, P9.1 audit log |
| Revoker | Ending placeholders on turn end, stop, removal and credential delete | Effect on the next request | P9.1 D6, P2.1 turn end |

## Decisions and rationale

### D1 — The proxy is its own small service on the same tunnel

Where it runs. Sandboxes sit at E2B, Daytona and InstaBox, outside the VPC, so the proxy needs a public address ([P7.1](../phase-7/PHASE7_P7.1_ECS_DEPLOYMENT_BEHIND_RIFT_TUNNEL.md) B-50). The tunnel of [P7.1](../phase-7/PHASE7_P7.1_ECS_DEPLOYMENT_BEHIND_RIFT_TUNNEL.md) D5 can carry one more hostname with no new connector and no load balancer. The choice is which process answers on it. [pass 1]

| Option | Gains | Costs |
|--------|-------|-------|
| A. A route group inside the API service | No new task, route table entry or task definition | The internet-facing API would hold the vault key and open tokens on the same process that serves logins; long streams share its connections and restarts; an API deploy cuts every model stream |
| B. Its own Fargate service behind the same tunnel on a second hostname | The API never opens a subscription token; its own timeouts, size and deploys; one image with a third start command ([P7.1](../phase-7/PHASE7_P7.1_ECS_DEPLOYMENT_BEHIND_RIFT_TUNNEL.md) D2 and D9 pattern) | One more small task, one more route at Cloudflare added by hand (P7.1 B-45), one more security group rule |
| C. Its own tunnel and connector | Isolated from Rift's connector restarts | One more tunnel token and sidecar; P7.1 Q36 already weighs this for the API |

**Recommendation: B.** The proxy is the one component that opens subscription tokens and faces the internet, so it should be small and separate. It reads the database and the vault key and nothing else; it holds no provider key for sandboxes and has no task role (P7.1 D4). The same shared-connector coupling that P7.1 Q36 names applies: if Rift's task restarts, model streams drop. Gate Q70, and Q71 for the hostname. [pass 1]

### D2 — A small proxy built in the agentbase repository

Build or adopt. OpenComputer's `oc-modelproxy` is a Go program that matches this job closely, but it identifies a caller by the Unix socket and process group on the same machine and takes credentials from a local control socket. A remote provider sandbox has neither (see [the note](indexing/OPENCOMPUTER_MODELPROXY.md)). [pass 1]

| Option | Gains | Costs |
|--------|-------|-------|
| A. Run `oc-modelproxy` and write a binder | Streaming, route allowlists and refusal shapes already built and tested | Its caller identity does not fit remote callers; a second language and build; its license and fit were read but not tested |
| B. A small proxy in the agentbase repository, borrowing its design | One language, the same vault and database, the same tests; only the pieces needed | We write and test stream handling ourselves |
| C. A hosted gateway product | Less to build | A third party would see tokens and prompts; subscription-token routing was not researched; contradicts the goal that only the control plane holds credentials |

**Recommendation: B.** Borrow the shape: an allowlist of routes, headers removed and set from a profile, a request body that is streamed and never read, provider-shaped refusals, and numbers-only telemetry. Do not copy its hardcoded OpenAI sign-in client id (B-80). Gate Q72. [pass 1]

### D3 — A per-turn placeholder is the caller's identity

How the proxy knows who calls. OpenComputer knows the caller from the machine; ours cannot. The placeholder must therefore be a bearer secret that the proxy can check, which is also what makes it dangerous if copied. So it is made narrow: it belongs to one turn, one provider, one pinned credential, and a short life. [pass 1]

| Option | Gains | Costs |
|--------|-------|-------|
| A. One per turn, valid only while the turn runs (proposed) | A leaked copy dies when the turn ends; the payer and message are known without a lookup of "whose turn is it" | One small row per turn |
| B. One per session, valid until the session stops | Fewer rows | Lives across idle time; a copy in a long-lived shared sandbox stays useful for days |
| C. One per sandbox | Simplest to mint | Spans several people's sessions in a shared sandbox; defeats the point |
| D. One static key for the whole service | No state | Anyone who reads it can spend every member's credential |

**Recommendation: A.** The placeholder has a recognizable prefix distinct from org API keys (proposed `abm_`), 32 random bytes, and is stored only as a hash. The record holds org, session, message, payer person, provider, the pinned credential id, the credential kind, creation time and expiry, and a revoke time. It is valid only while its message is running and not past its expiry, which is the turn's own time limit plus a small slack. The placeholder is still a bearer secret during the turn, so [D12](#d12--what-it-removes-and-what-it-unblocks) states what that means for shared sandboxes. Gate Q73. [pass 1]

### D4 — The worker chooses the credential, the proxy opens it

Whose credential. [P9.1](../phase-9/PHASE9_P9.1_MEMBERSHIPS_USERS_ORGS_ACCOUNTS.md) D3 sets the order: the sender's own subscription for the provider if connected and not expired, then the org's own API key, else a clear failure before any sandbox exists. P10.1 keeps that rule and splits the work. At turn start the worker runs the order, picks one credential and writes its id and kind into the placeholder record. The proxy then opens exactly that credential for every request of the turn. [pass 1]

- The proxy opens the sealed value from Postgres with the vault key (AES-256-GCM, `src/credentials/vault.ts`) for each request and does not keep it past the request, except a refreshed ChatGPT login held in memory for its short life. [pass 1]
- A credential that was removed, expired or replaced after the turn began is refused on the next request with a plain reason, and the turn fails with that reason. A replaced subscription token takes effect on the next request. [pass 1]
- The worker no longer needs the vault key for model tokens. The proxy is the only opener of subscription tokens. [pass 1]
- A rate or plan limit from the provider is returned to the harness unchanged. The proxy does not switch to the org key by itself, because that would move spend to the org without anyone choosing it (P9.1 D7 rejects a silent fallback for the same reason). Gate Q74. [pass 1]

### D5 — The Anthropic side: API keys and subscription tokens

The Anthropic route. Claude Code reads its gateway address from `ANTHROPIC_BASE_URL` and takes a gateway credential from `ANTHROPIC_AUTH_TOKEN` (sent as a bearer header), `ANTHROPIC_API_KEY` (sent as the `x-api-key` header) or a helper command. Anthropic documents a gateway that holds the provider credential, and says gateways must pass `anthropic-beta` and `anthropic-version` unchanged. They must also pass the `Authorization` header when a claude.ai login authenticates the request, because that header carries an OAuth capability the upstream requires and stripping it fails with 401 ([compatibility guide](https://code.claude.com/docs/en/llm-gateway-protocol)). [S]

The proxy exposes the Messages path and the token-count path only; every other path is refused. For an org or personal API key it removes the client's credential headers and sets `x-api-key` with the real key. For a subscription token it removes the client's credential header, sets `Authorization` with the real token as a bearer, and passes `anthropic-beta`, `anthropic-version` and the client's identifying headers through unchanged. OpenComputer's subscription profile also requires the client to identify as Claude Code and to send the OAuth capability, so a stolen placeholder used from a plain script is refused; the proxy borrows that guard, which stops casual misuse and not a determined copier. [I]

The harness side, set by the worker for each turn: `ANTHROPIC_BASE_URL` points at the proxy hostname with no path; the placeholder goes in one credential variable only; the other credential variables are cleared; and `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` is set to 1 so background traffic does not try to reach the internet outside the gateway (documented). For an API-key turn the placeholder goes in `ANTHROPIC_API_KEY`. For a subscription turn OpenComputer's code puts the placeholder in `CLAUDE_CODE_OAUTH_TOKEN` so that Claude Code still sends the OAuth-style request headers; that is the pattern OpenComputer ships, and Anthropic's pages do not document it for a non-Anthropic host (B-72). [S, G]

| Option | Gains | Costs |
|--------|-------|-------|
| A. API key through the key variable; subscription through the OAuth token variable with a placeholder (proposed) | Matches OpenComputer's shipped pattern; the client sends the headers the upstream expects | The subscription half relies on behavior not in Anthropic's pages (B-72, B-73) |
| B. Subscription token through the bearer variable | Documented gateway variable | A gateway credential replaces the plan login in Claude Code's logic, and the docs say the plan's limits do not apply to that traffic; the upstream may then refuse an OAuth token without the capability header |
| C. API keys only for Anthropic | No unverified behavior; no terms risk | Loses the personal plan, which is the owner's stated need |

**Recommendation: A**, with the subscription half shipped behind the gate of [D11](#d11--subscription-routing-is-off-until-the-owner-turns-it-on-per-person) and a live check first (B-72, B-73). Gate Q75. [pass 1]

### D6 — The OpenAI side: API key first, the ChatGPT login later

Codex. Codex reads a custom provider from its user-level configuration: a base address, an environment variable name for the key, the Responses wire format, and optionally WebSocket support. The worker's Codex command already passes configuration with `-c` overrides, so the provider can be passed the same way. The placeholder goes in the named variable, and no `auth.json` is written. [S for the settings; G that `-c` can set a provider table, B-76]

For an OpenAI API key the proxy forwards the Responses path to `api.openai.com` with the real key as a bearer. WebSocket support is set off in the generated provider so the stream is plain server-sent events; this keeps the first build to one transport (B-76). [S, I]

The ChatGPT login is the hard case, and the research does not close it. Codex's own login path uses a different upstream than the public API: OpenComputer's gateway for OpenCode forwards to `chatgpt.com/backend-api/codex/responses` with a bearer access token and an account header, and its comments say an ordinary API request with a ChatGPT token is not the Codex contract. OpenComputer's public model proxy has no ChatGPT profile, its own Codex relay answers "unavailable", and Codex's documented way to use ChatGPT credentials through a proxy sets `requires_openai_auth`, which makes Codex read real tokens from `auth.json` in the sandbox. That contradicts G1. No source shows the Codex binary accepting a placeholder and a custom address while the real ChatGPT token lives in the proxy (B-75). [S, G]

| Option | Gains | Costs |
|--------|-------|-------|
| A. Codex through an OpenAI API key now; the ChatGPT login after B-75 and B-74 are answered (proposed) | Ships what is verifiable; no terms risk | Codex users need an OpenAI key at first, as P9.1 D3 already assumes |
| B. Ship the ChatGPT login now with the `requires_openai_auth` path | Matches the documented proxy route | Real tokens inside the sandbox; the stand-in's problem returns |
| C. Build a ChatGPT profile on the unverified upstream | Meets the owner's ask in full | Rests on an undocumented contract the provider may change; OpenAI's terms say stored tokens must stay under the user's control (B-74) |

**Recommendation: A.** The proxy's profile table is built so a ChatGPT profile is one more entry later: the upstream address, the headers to set, and a control-plane refresh about 60 seconds before expiry that keeps the old refresh token when none is returned, with refresh serialized so parallel turns do not race (P3.3 D3, Q16, B-19). Gate Q76. [pass 1]

### D7 — Streaming passes through unchanged

Streaming and the edge. The proxy streams the request body to the provider without reading it and flushes the response as each piece arrives. Anthropic's guide says a gateway that buffers stalls Claude Code, and that a gateway which strips the provider's keepalive events can trip Claude Code's idle timeout during long thinking pauses; the proxy therefore forwards every event, including pings, and adds nothing. [S]

The edge limits come from [P7.1](../phase-7/PHASE7_P7.1_ECS_DEPLOYMENT_BEHIND_RIFT_TUNNEL.md) D6: Cloudflare closes a proxied request with no response within 125 seconds. Provider streams send bytes continuously, so this binds only a response that stays silent that long (B-77). A web application firewall can block prompts that look like markup; Anthropic advises exempting the Messages path from body inspection. The proxy hostname gets no caching, no challenge pages and no body inspection rules, set at the Cloudflare zone by hand. [S, G]

- The proxy sets a ceiling per request (placeholder: 10 minutes, the figure OpenComputer's relay uses). A request over the ceiling is closed with a plain error. [S for the figure, I]
- A deploy replaces the task and cuts open streams. ECS allows at most 120 seconds to stop (P7.1 D8). One task at a time is the proposal; the harness's retry on a dropped stream is not verified (B-81). Gate Q79. [pass 1]

### D8 — Mint, expire and revoke

The life of a placeholder. [pass 1]

| Event | What happens |
|-------|--------------|
| Turn start | The worker picks the credential (D4), writes the placeholder record, and starts the harness with the placeholder and the proxy address |
| Each request | The proxy hashes the presented placeholder, looks it up, and checks it is unexpired, not revoked and that its message is still running; no cache is kept beyond the request, so a revoke applies on the next call |
| Turn end (done, failed or cancelled) | The worker revokes the placeholder; a leftover copy is dead |
| Session stop | The stop route revokes every placeholder of the session |
| Member removal or leave | The removal of [P9.1](../phase-9/PHASE9_P9.1_MEMBERSHIPS_USERS_ORGS_ACCOUNTS.md) D6 also revokes every open placeholder whose payer or creator is that person |
| Credential deleted or replaced | The next request fails; the placeholder is not rewritten |
| Crash | The expiry (turn limit plus slack) ends a placeholder the worker never revoked; a sweep deletes rows after seven days |

"Rotation" is a new placeholder each turn rather than a change of a live one; a long turn keeps its placeholder until it ends. A resumed or reattached run (P2.1) gets a new one, and the old one is revoked. [pass 1]

### D9 — Limits per credential

The cap. [P9.1](../phase-9/PHASE9_P9.1_MEMBERSHIPS_USERS_ORGS_ACCOUNTS.md) Q63 caps concurrent turns per personal subscription; the worker enforces that when it claims a message. The proxy adds a second, smaller guard: a cap on requests in flight per credential id, answered with a rate-limit error and a retry hint, as OpenComputer's concurrency profile does. A turn with parallel subagents sends several requests at once, so the proxy cap is larger than the turn cap. The numbers are placeholders the owner sets and measures (B-79). The count lives in memory with one proxy task; more than one task needs a shared count (Q79). Gate Q78. [pass 1]

The proxy also bounds request size at the edge's limits and refuses a path or method outside the table. It does not meter tokens or spend. [pass 1]

### D10 — Log numbers only

Logging and scrubbing. Each request writes one row of scalar facts: org, person, session, message, provider, credential kind and id (never value), route name, status, time to first byte, total time, bytes in and out, and the provider's rate-limit headers where present. Nothing else is stored or logged: no request or response body, no header value that carries a credential, no model text. OpenComputer's telemetry is built the same way, with scalars only. [S for the pattern]

- Token counts need the response's usage fields, which sit inside stream events. Parsing them means reading the stream, which the proxy otherwise never does. Proposal: v1 logs headers and sizes only; a later change may read numeric usage fields from a bounded copy of the final events, keeping nothing else. Gate Q77. [pass 1]
- The placeholder pattern joins the existing scrub rules so it never reaches an event, error or log line (P9.1 L5 pattern). The real token is never in the worker or the API, so it cannot reach their logs. Error text from the provider is passed to the harness unchanged and is not stored. [pass 1]
- A usage row never carries a credential; only the audit trail of P9.1 D8 names the credential kind a turn used. [pass 1]

### D11 — Subscription routing is off until the owner turns it on per person

The terms risk, restated. The proxy stores a person's plan token and forwards requests with it from a server. Anthropic's legal page says developers may not "collect, store, or intermediate Claude.ai credentials or session tokens", though an end user may sign in to the unmodified binary on a hosting platform; this design is the clearest "intermediate" pattern. OpenAI's Sign in with ChatGPT terms say stored tokens must stay local and under the user's control. Neither provider has confirmed this use in writing (P3.3 Q14, B-20, B-21; P9.1 B-60). API keys fall under the commercial terms and carry no such risk. This is a flagged risk, not a ruling, and not legal advice. [S for the quotes, I for the reading]

| Option | Gains | Costs |
|--------|-------|-------|
| A. Subscription routing works only for people on an operator list (the owner), API keys for everyone (proposed) | Matches P3.3 Q14 option A; an API-key proxy is safe to ship to anyone | A flag and a list to maintain |
| B. Subscription routing on for every member | Matches the product ask | Exactly the pattern the terms flag, for customers |
| C. API keys only until written answers arrive | No risk | The owner's own plan stops working through the proxy |

**Recommendation: A.** The check sits at turn start (the worker refuses a subscription credential for an unlisted person) and again in the proxy (a placeholder whose credential kind is a subscription and whose payer is unlisted is refused). Gate Q75 also covers this. The proxy does not make the risk smaller; it makes it more visible, because it is the single place that holds tokens. [pass 1]

### D12 — What it removes and what it unblocks

Three things change when the proxy ships. [pass 1]

- **The stand-in goes.** `src/worker/turn.ts` no longer opens the token or builds the credential variable into the command line. It writes the placeholder record and sets the proxy address and placeholder instead. The stand-in is deleted, not left behind a flag, so no path puts a real token on a command line again. Gate Q81. [pass 1]
- **Codex gains a mapping** for an API key through the custom provider of [D6](#d6--the-openai-side-api-key-first-the-chatgpt-login-later). [pass 1]
- **Shared sandboxes can accept a personal login** under the rule of P9.1 D5, with one honest limit. The real token is never in the sandbox. The placeholder is, and it works from anywhere on the internet while its turn runs, so another process on the same machine could read it from the process list and spend that person's credential until the turn ends, only on the allowed model routes, with every request logged. That is a far smaller exposure than the real token, which lives for a year, but it is not zero. Options to narrow it: pin a placeholder to the first source address that uses it; run each session as its own operating-system user (not in P5.1); or keep refusing personal logins in shared sandboxes. Gate Q80. [pass 1]

| Item | Today | After P10.1 |
|------|-------|-------------|
| Token on the sandbox's command line | Yes | Never |
| Personal login in a personal sandbox | Allowed by injection | Allowed through the proxy |
| Personal login in a shared sandbox | Refused (P9.1 D5) | Allowed under Q80 |
| Codex | Fails with a stated reason | Works with an OpenAI API key; ChatGPT login after B-75 |
| P9.1 B-62 | Open | Closed by this phase once built |

### D13 — Build slices

Build order. P10.1 comes first, before the P9.1 slices and before the P5.1 shared-sandbox rules, by the owner's decision of 2026-12-02. Each slice ships alone and leaves the system working. [pass 1]

| Slice | Contents | Result |
|-------|----------|--------|
| 1 | The proxy service, the placeholder record and caller check, the route table and stream relay, the usage row; Claude Code with an API key only; the deployed service and hostname (P7.1 pattern); a streaming test through the tunnel (B-77) | A Claude run holds no key and streams through the proxy |
| 2 | Claude Code with the owner's subscription token behind the operator list (D11); live checks B-72 and B-73; the stand-in deleted from the worker (Q81) | The owner's plan works with nothing on the command line |
| 3 | Revocation hooks for stop and member removal; the per-credential in-flight cap; the sweep | Stop and removal end model access at once |
| 4 | Codex with an OpenAI API key through the custom provider | Codex works |
| 5 | Shared sandboxes accept a personal login under Q80 (needs P5.1 code and P9.1 D5) | P9.1 B-62 closed |
| 6 | The ChatGPT login for Codex, if B-74, B-75 and B-80 are answered | A personal Codex login works |

**Recommendation:** build in this order. Slices 1 to 3 do not need P9.1 code: the proxy uses today's session creator as the payer, and later the message sender. Gate Q82. [pass 1]

## Invariants

- **L1 —** A sandbox never receives a real provider credential for a proxied run. [pass 1]
- **L2 —** A placeholder is accepted only for its own provider and the allowed routes, and only while its message is running and it is unexpired and unrevoked. [pass 1]
- **L3 —** The proxy never stores or logs a request or response body, a credential or an authorization header value. [pass 1]
- **L4 —** The proxy forwards the request body and the response stream unchanged. [pass 1]
- **L5 —** Only the proxy opens a subscription token, and only for a credential pinned to a live placeholder. [pass 1]
- **L6 —** A revoke, stop, removal or credential change takes effect on the next request. [pass 1]
- **L7 —** A subscription credential is used only for a person the operator has enabled (D11). [pass 1]

## Unresolved questions and blockers

| Id | Assumption or unknown | Source or evidence gap | Affected decision / blocked work | Resolution needed |
|----|-----------------------|------------------------|----------------------------------|-------------------|
| Q70 | The proxy is its own Fargate service behind the same tunnel (proposed); or a route group inside the API; or its own tunnel | D1; P7.1 B-50 asks this and P7.1 Q36 weighs the shared connector | D1, D13 | Owner gate: A own service; B inside the API; C own tunnel |
| Q71 | The hostname is `agentbase-models.rift.gripe` (proposed), one label under the zone, so the base addresses need no path; the API keeps its own host | A deeper subdomain needs an advanced certificate (P7.1 Cloudflare note); Claude Code's base address with a path was not tested | D1, D5 | Owner gate: A this host; B another host; C path prefix on the API host |
| Q72 | Build a small proxy in the agentbase repository, borrowing OpenComputer's design (proposed); or run `oc-modelproxy`; or a hosted gateway | OpenComputer's caller identity is local to a machine | D2 | Owner gate: A build; B adopt and write a binder; C hosted |
| Q73 | A placeholder per turn, valid while its message runs plus slack (proposed); or per session; or per sandbox | A longer life makes a leaked copy more useful | D3, D8 | Owner gate: A per turn; B per session; C per sandbox |
| Q74 | No silent switch from a subscription to the org key on a limit error (proposed); or fail over | P9.1 D7 rejects a silent fallback; failover moves spend to the org unseen | D4 | Owner gate: A no failover; B fail over and tell the person |
| Q75 | Subscription routing for an operator-listed person only, API keys for all (proposed); or for every member; or API keys only | P3.3 Q14; Anthropic and OpenAI have not confirmed in writing | D5, D11 | Owner gate: A listed only; B every member; C API keys only |
| Q76 | Codex through an OpenAI API key first; the ChatGPT login only after B-74, B-75 and B-80 (proposed); or ship the ChatGPT login on the unverified route | No source shows the Codex binary using a placeholder with a ChatGPT login through a custom address | D6 | Owner gate: A key first; B ChatGPT now; C no ChatGPT login |
| Q77 | v1 logs status, timing, sizes and rate-limit headers only (proposed); or also reads numeric usage from the stream; or logs nothing | Reading usage means touching the stream | D10 | Owner gate: A scalars only; B plus usage numbers later; C none |
| Q78 | A cap on requests in flight per credential, beside P9.1 Q63's turn cap; placeholder value 8 (proposed); or only the turn cap | Parallel subagents send several requests at once; no plan number is published (P9.1 B-61) | D9 | Owner gate: A both; B turn cap only; C other numbers |
| Q79 | One proxy task, deployed at a quiet moment (proposed); or two with a shared count | Two tasks would need a shared in-flight count and still cut streams on a deploy | D7, D9 | Owner gate: A one task; B two tasks |
| Q80 | A shared sandbox accepts a personal login through the proxy, with the placeholder pinned to its first source address (proposed); or no pin; or keep refusing | The placeholder is readable on a shared machine for the length of a turn; source addresses of providers are unknown (B-78) | D12 | Owner gate: A with pin; B without; C keep refusing until per-session users exist |
| Q81 | The stand-in is deleted when slice 2 ships, with no flag left behind (proposed); or kept behind a flag | A flag keeps a path that puts a token on a command line | D12 | Owner gate: A delete; B flag |
| Q82 | Build in the order of D13 (proposed) | The owner fixed that P10.1 is first; the slice order inside it is the designer's | D13 | Owner gate: A this order; B API-key Codex before the owner's subscription; C other |
| B-72 | Whether the current Claude Code binary, given a placeholder in `CLAUDE_CODE_OAUTH_TOKEN` and a non-Anthropic base address, still sends OAuth-style requests (identifying headers and the OAuth capability in `anthropic-beta`), and accepts a placeholder of any shape | OpenComputer's code does this and requires those headers; Anthropic's pages describe a saved login with a base address, not this variable | D5 | A live check against one Claude Code version, with a stub upstream |
| B-73 | Whether Anthropic accepts a plan token bearer from a datacenter address, forwarded by a proxy, for the owner's own use | No public statement; consumer terms bar automated access except where permitted | D5, D11 | A test with the owner's own token, and the written answer of B-74 |
| B-74 | Whether Anthropic and OpenAI allow a service to hold and forward a person's plan token | Extends P3.3 B-20, B-21 and P9.1 B-60; the legal pages quoted in D11 read 2026-12-02 | D11, Q75, Q76 | Written answers from both providers |
| B-75 | How Codex with a ChatGPT login can use a custom address and a placeholder; the exact upstream, headers and any account header | OpenComputer's gateway names an upstream for OpenCode only; Codex's `requires_openai_auth` path reads real tokens locally; no profile exists in `oc-modelproxy` | D6, Q76 | Codex source or a stub-upstream test showing what the binary sends |
| B-76 | Whether a `-c` override can set a provider table, and whether setting WebSocket support off is honored | Docs list the keys and say project-local files cannot set providers; the command line was not tested | D6 | A test on the Codex version in the base image |
| B-77 | Whether streams pass the tunnel unbuffered past 125 seconds of model time, with large request bodies and without a firewall blocking prompts | Extends P7.1 B-43 and B-44; Anthropic warns of firewall body rules | D7 | A test through the hostname with a long thinking turn and a large prompt |
| B-78 | Whether each provider's sandboxes can reach the hostname, whether their source addresses are stable per sandbox, and whether Claude Code works with nonessential traffic off | Provider network policies were not read; documented traffic list names direct calls to Anthropic for fast mode | D5, D12, Q80 | Per-provider egress check |
| B-79 | How many requests in flight a turn with subagents sends, and what a plan sustains | No measurement; P9.1 B-61 | D9, Q78 | A measurement on one run |
| B-80 | How to refresh a ChatGPT login without copying OpenComputer's hardcoded OpenAI client id, and whether refresh tokens rotate | OpenComputer hardcodes an id; P3.3 B-19 open | D6 | Codex or OpenAI documentation of the issuer's refresh rule |
| B-81 | What Claude Code and Codex do when the proxy drops a stream mid-response, for example on a deploy | Not read; Claude Code adds retries each release | D7, Q79 | A test that closes the stream mid-turn |

## Relevant cross-cutting concerns

**Privacy.** Every prompt and answer passes through Cloudflare's edge and the proxy, which holds them only in transit. Nothing in a log may contain them (L3). **Security.** The proxy is the one internet-facing place that opens subscription tokens, so it is small, has no task role, and reads only placeholders, credentials and sessions. A placeholder is a bearer secret for a turn; [D12](#d12--what-it-removes-and-what-it-unblocks) states the limit. **Terms.** Subscription tokens through a proxy are the pattern the providers' pages warn about; the design keeps it off for everyone but listed people until written answers exist (D11). API keys are safe. This is a risk, not a ruling. **Availability.** One task and a shared connector mean a restart cuts streams; the harness retry is untested (B-81). **Compatibility.** Claude Code adds headers and beta values each release; the proxy forwards them unchanged and never allowlists values. **Cost.** One small Fargate task and no load balancer. **Operations.** The route at Cloudflare is added by hand (P7.1 B-45). [pass 1]

## Changelog

| Pass | Date | Status | Ids | Change | Rejected | Picked by |
|------|------|--------|-----|--------|----------|-----------|
| 1 | 2026-12-02 | draft | G1–G5, D1–D13, L1–L7, Q70–Q82, B-72–B-81 | New phase: the model proxy. Realizes P3.3 D3, answers P7.1 B-50, unblocks P9.1 B-62 and the stand-in's removal; edits no earlier spec. P10.1 is first in the build order, ahead of the P9.1 slices and the P5.1 shared-sandbox personal-login rules | D1: the API service as host, which would open tokens on the login-facing process. D2: running `oc-modelproxy` as is, whose caller identity is local to a machine, and a hosted gateway, which would see tokens. D3: one static key, which exposes every credential. D5: the bearer variable for subscription tokens, which Anthropic says replaces the plan login. D6: the ChatGPT login through `requires_openai_auth`, which puts real tokens in the sandbox. D4: a silent switch to the org key | owner, t513u and t515u (build the model proxy first; write a phase for it); the options, numbers and slice order in D1–D13 proposed by designer, not reviewed |
