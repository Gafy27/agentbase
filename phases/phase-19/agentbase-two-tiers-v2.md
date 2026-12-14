# Two tiers: desktop and cloud

How agentbase runs coding agents in sandboxes without ever losing control of the
model credential, in two deployment shapes that share one component.

The credential is the user's Claude subscription. It is spent through the proxy
on both tiers and it never enters a sandbox, on any provider, under any
configuration. There is no second mode.

Reads with `agentbase-credentials-and-identity.md` (the model) and
`agentbase-proxy-v1.md` (the build).

## The problem in one paragraph

Claude Code runs inside the sandbox, so something has to give it a model
credential. Putting the real credential in the box means an injected agent can
read it, and it means the box can spend the account from anywhere. Putting a
proxy in front of the provider means the credential never enters the box, and
the box only ever holds a placeholder that dies with its session. The two tiers
differ in exactly one way: where that proxy runs, and therefore who holds the
credential.

## What is shared

One proxy binary, same rules in both tiers. The rules below are not defaults.
They are the invariant, and a provider that cannot satisfy them is not
supported rather than supported badly.

1. **Placeholder per session, minted at start, deleted on stop.** A copied
   placeholder stops working when the sandbox stops. The proxy also enforces
   expiry itself, independent of the stop event, so a missed end event cannot
   leave a live placeholder behind.
2. **Substitution happens in the auth header only** — `Authorization` or
   `x-api-key`. Never in a URL, never in a body, never in another header. If the
   placeholder turns up anywhere else in the request, the proxy refuses it. This
   is what stops a provider that echoes your placeholder somewhere unexpected
   from leaking the real credential.
3. **The credential picks the host, not the profile.** An Anthropic credential
   is only ever sent to Anthropic. The profile chooses which credential a session
   uses; it never chooses where that credential can go. A route allowlist on top
   of that is belt and braces, not the control.
4. **The proxy holds everything renewable.** If a credential has a refresh
   token, an OAuth secret or a re-auth path, that material lives in the proxy and
   nowhere else. The box receives a placeholder and a base URL. It never receives
   a refresh token, and it never sees a provider's sign-in flow.
5. **Unproxiable credentials are withheld, not degraded.** A credential the
   proxy cannot substitute — AWS-signed Bedrock requests, a key that has to be
   presented to a host the proxy cannot reach — is not offered to that provider.
   There is no fallback that writes the real secret into the box.
6. **The placeholder is bound to the box identity.** The proxy requires the
   placeholder and the box's identity token together. A placeholder lifted from
   one sandbox and replayed from another is refused, even while both are live.
   This goes one step past the reference implementation, which relies on
   lifetime alone.
7. **Short-lived signed session token and per-turn tokens.** The session token
   carries session id, device id, expiry and the placeholder hash, and the proxy
   verifies it offline against a key received at install. Per-turn tokens are
   minted for the turn pump. Revoking a session does not require destroying the
   device.
8. **No credential, placeholder or body in any log.** Not at debug level, not in
   an error path, not in a crash dump.
9. **Fail closed.** If the proxy is unreachable, the session stops. It does not
   fall back to a real credential, and there is no configuration that makes it.
10. **The credential at rest lives on the machine that owns it**, in the OS
    keychain where there is one, otherwise a 0600 file outside the data folder.
    Never backed up, exported or synced. No route returns it and nothing logs it.
11. **Secrets reach a child through an inherited pipe, never an environment
    variable**, and the process strips them from its own environment at startup.
    `/proc/<pid>/environ` is readable by the same user, so an environment
    variable is a public file with extra steps.
12. **A CLI login is never copied to a second machine.** A single-use refresh
    token on two computers signs the loser out. If the credential rotates on use,
    the same subscription cannot be live on desktop and cloud at the same time,
    and the UI has to say which one currently holds it.
13. **GitHub through a GitHub App**, installation token minted per session, one
    hour. **Egress on the device**: the proxy endpoint and nothing else, plus
    registries if the toolchain installs at boot.

A device carries one field saying which tier it is on. Nothing downstream of
that field needs to care.

## Desktop tier

The proxy runs inside the desktop app. The credential comes out of the OS
keychain and lives in the proxy's memory. Nothing is stored on agentbase
infrastructure.

    Claude Code (sandbox)
        ANTHROPIC_BASE_URL=https://relay.agentbase.dev/s/<session>
        ANTHROPIC_API_KEY=<placeholder>
              |
              v
    relay  (public, routes by session, cannot read the frames)
              |  outbound WebSocket, opened by the desktop
              v
    desktop proxy  (127.0.0.1, loopback only)
        verifies the session and the box identity offline
        swaps in the real credential in the auth header
              |
              v
    provider

Sequence:

1. The app starts the proxy on loopback and opens one outbound WebSocket to the
   relay, authenticated with the device's refresh secret.
2. The control plane mints the placeholder and the signed session token, and
   tells the relay which device owns the session.
3. The sandbox gets the placeholder, the session URL and its box identity, and
   nothing else.
4. The sandbox calls the relay, the relay routes down the socket, the desktop
   proxy verifies the token offline, adds the real credential, calls the
   provider, and streams the answer back the same way.

Two requirements that are easy to get wrong:

- The desktop proxy validates without calling the control plane. A signature and
  a public key received at install, or every sandbox start depends on your
  availability and you have rebuilt the dependency you were avoiding.
- The frames are sealed end to end between the sandbox and the desktop proxy.
  Otherwise the relay, which you operate, sees every prompt and every completion,
  which is a larger custody problem than holding a credential.

What the user gets: their credential never leaves their machine, and the sandbox
they run talks to the provider through a process they can see. What it costs: a
closed laptop stops cloud sessions, every token takes two extra hops, and the
relay has to be running.

## Cloud tier

Cloud is not a service you operate for everyone. It is a machine you provision
for one customer: the same proxy binary, on a machine that owns that customer's
credential, with a public HTTPS address or with the sandbox on the same machine.

    Claude Code (sandbox, local or remote)
        ANTHROPIC_BASE_URL=https://<machine>/s/<session>   or  http://127.0.0.1:<port>
        ANTHROPIC_API_KEY=<placeholder>
              |
              v
    proxy on that machine
        placeholder hash -> session, box identity, profile, credential, host
        refuses anything not live, or not from its own box
        swaps the auth header, forwards, streams back
              |
              v
    provider

Sequence:

1. Provisioning creates the machine and the credential binding for that one
   customer, and nothing else.
2. The control plane mints the placeholder and stores its hash against the
   session and the box identity, on that machine.
3. The sandbox calls the proxy with the placeholder and its box identity.
4. On stop the binding is deleted and the placeholder dies.

Why one machine per customer instead of one shared proxy:

- **There is no shared credential store**, so there is no single dump that
  reaches every customer. A compromise costs one machine and one credential, and
  that failure stops existing rather than being mitigated by process.
- **The choke point survives.** Per-turn metering, rate limits and cut-off all
  still work, per customer, because the proxy is still on the path.
- **It is the shape the device model already has.** A machine that runs sessions
  is a device; a cloud machine is one kind of device, not a separate product.

What it costs: an idle machine costs money where a sleeping sandbox does not, so
auto-suspend is a requirement rather than a nicety. And it does not reduce the
terms exposure at all, because the proxy is still in the model path.

Obligations that come with the tier, none of them optional:

- Credential at rest on that machine, per rule 10, and a destroy path that does
  not depend on the credential.
- Fail closed after a restart: empty memory means the session stops, never a
  fallback to something read off disk at request time.
- Publish a security page that says where the credential sits, what a breach of
  that machine reaches, and what it does not.
- Per-placeholder and per-credential rate limits, so one runaway session cannot
  spend the account.

What the user gets: agents that keep running when their own machine is shut,
nothing to install, and the same sentence as the desktop tier: your credential
is on a machine, and the box never holds it.

## Where this follows boat, and where it does not

Boat is the reference implementation for credential custody in a sandbox
product, and the rules above are its rules: placeholders that die at stop,
substitution in the auth header only, one credential per provider host,
renewals held behind the proxy, unproxiable credentials withheld rather than
handed over.

Two deliberate differences:

- **Boat lets a user turn the proxy off** and accept the real secret in shell
  variables. agentbase does not. One mode, always on. A toggle that writes the
  subscription into a box is the one thing this design exists to prevent, and a
  toggle is also the thing a customer's security review will find.
- **Boat binds placeholders by lifetime.** agentbase binds them to the box
  identity as well, so a placeholder copied out of a live sandbox does not work
  from another one.
- **Boat puts the proxy in a shared multi-tenant service.** agentbase puts it on
  the machine that owns the credential, one per customer. Same rules, smaller
  blast radius, more machines to pay for.

## Why both

The desktop tier sells itself to an individual: we never see your credential,
and the sentence is short. The cloud tier is the only one that works for
overnight builds, scheduled runs, webhooks, or a session shared with someone
else, and it is the one a company will pay for.

Split along that line: personal accounts on desktop, teams on cloud. The desktop
tier is close to free. The cloud tier is where the money and the paperwork both
live.

## Build order

1. The proxy binary, loopback placement, with rules 1, 2, 3, 6 and 10 enforced
   from the first commit and a test that fails if a real credential is ever
   written into a box. Loopback first because it is the cheapest proof and it
   needs no relay and no second machine.
2. Minting, revocation and proxy-side expiry on start and stop.
3. Credential at rest on the machine: keychain or a 0600 file outside the data
   folder, plus the forget action.
4. Desktop packaging: SQLite, a local token for the CLI to reach the app, and the
   relay with sealed frames for the remote-sandbox case.
5. Cloud placement: provision one machine per customer, run the same proxy there,
   sandbox local or remote.
6. GitHub App and per-session installation tokens, then the device egress
   allowlist.

Steps 1 to 3 are the whole credential story and both tiers share them. That is
the reason for the order: the expensive, differentiating part is the proxy and
the storage, not the packaging.

## Do not

- Do not accept a client-supplied upstream, and do not let the profile choose a
  host. The credential chooses the host.
- Do not put the credential in the body, or in any header but the auth header.
- Do not let a placeholder outlive its session, not even briefly, and not as a
  convenience for resume.
- Do not add a fallback that writes the real credential into a box when the
  proxy is down, or for a provider that cannot be proxied, or behind a flag for
  a customer who asked. Withhold the capability instead.
- Do not run the relay unsealed and call it private.
- Do not let the control plane reach a device as anything but an operator.

## The subscription, and the terms exposure

The credential is the user's Claude subscription, produced by
`claude setup-token`. That decision stands. What follows is the exposure it
carries, stated once and then mitigated, not reopened.

Anthropic's consumer terms restrict OAuth tokens from Free, Pro and Max plans to
Claude Code and Claude.ai, and state that using them in "any other product,
tool, or service — including the Agent SDK" violates those terms. This is the
current published text, not a rumor:

- https://www.theregister.com/software/2026/02/20/anthropic-clarifies-ban-on-third-party-tool-access-to-claude/5014546
- https://assets.claude.com/ed7f1f94a2ecb7657fb4be5af6f66c66b38fb148.pdf

Three consequences, in order of how much they matter:

1. **The user's account is the thing at risk, not agentbase's.** A flag lands on
   the person who signed in. The product must say this before a subscription is
   connected, in one sentence, on the connect screen. Anything less is a customer
   finding out later.
2. **The harness decides how much cover you have.** A subscription spent by the
   real Claude Code CLI is the shape the terms contemplate; the same token spent
   by a custom loop is the shape they name. So: on the subscription path, drive
   the real Claude Code CLI. Reserve API keys for your own loop, and for any
   customer who needs a terms-clean answer for a security review.
3. **Architecture does not fix it, but it does limit it.** The box never holding
   the credential means a compromise costs the attacker the placeholder and the
   session, and the credential stays revocable at the proxy. That is the reason
   to keep the rules above even though the terms risk exists regardless.

Anyone building this has to hold both facts: the terms say no, and the product
ships the subscription path anyway. Recording only the second is what would bite
you in a review. Recording only the first is not a design.

## Decisions

1. **Credential type is the user's Claude subscription.** `claude setup-token`,
   long-lived. Terms exposure recorded above, accepted by the operator, mitigated
   by proxy-only custody, Claude Code as the harness on that path, and API keys
   offered to anyone who needs the clean answer. Not a launch gate. It is a
   sentence on the connect screen and a paragraph on the security page.
2. **One credential mode: proxy, on every provider.** The inherited mode is
   gone. No provider gets the token written into the box, whatever its egress
   controls look like. A provider that can enforce a deny-by-default egress
   allowlist outside the guest gets that as an extra, never as the reason to skip
   the proxy. With inherited gone, so are its caveats: no provider sees the
   credential on the wire because of TLS termination, rotation is a proxy
   operation rather than a recreate-the-box, and a prompt injection inside the
   box has nothing worth reading.
3. **The proxy holding the credential is the design, not a violation of it.**
   The earlier version treated InstaBox's proxied subscription as the custody
   case the document was written to avoid. That was backwards. What the document
   avoids is the box holding it. A credential in the proxy is the operator's
   trusted boundary; a credential in the guest is a compromise waiting for a
   prompt.
4. **A device is any machine that runs sessions, and its identity is its own
   credential.** A user's laptop is a device, and so is a cloud sandbox. Each
   device has an identity, minted at creation, bound to its owner, stored as a
   hash, revoked on destroy. The device identity authenticates state, events and
   approvals; it is not the session credential. Sessions get their own short-lived
   tokens, and the turn pump gets per-turn tokens. The current `device` provider
   (`src/api/device.ts`, `docs/device-sandboxes.md`) becomes one *kind* of device,
   the user's own computer, and is renamed in the UI to "my computer" so the word
   stops carrying two meanings.
5. **Desktop tier storage is SQLite with no Postgres.** Cloud tier keeps
   Postgres. The queue and turn code must use SQL both accept — about 29
   Postgres-only spots in the current code. The risk is not those 29, it is the
   next one somebody writes. Gate it: the desktop suite runs against SQLite in CI
   on every change, so a `jsonb` column or an `ON CONFLICT` variant fails the
   build instead of breaking desktop silently.
6. **Tenancy is per user.** Org membership, org API keys and org connections go.
   One owner column on every device and session.
7. **Sharing is a scoped session key, not a shared device.** A grant is a key
   limited to one session: it cannot list other sessions, cannot read billing,
   cannot create or destroy, and revoking it ends that user's access to that
   session. The owner's subscription pays for it, the UI says so before the key
   is issued, and the grant is logged against the owner. Sharing a whole device
   is not offered in v1; it multiplies revocation, session ownership and audit
   for a feature nobody has asked for yet.
8. **Cloud tier shape is a machine per customer.** The proxy runs on the
   machine that owns the credential, exactly as it does on the desktop, and the
   only difference is who owns the machine. There is no shared credential store,
   so there is no crown jewel to defend, and a breach reaches one customer
   instead of all of them. A shared multi-tenant proxy is the later option, for
   when the cost of idle machines forces it, and it buys back that risk. Revised
   from the previous version, which had this backwards: multi-tenancy is boat's
   unit because boat has no machines, and this design's unit is a machine.
9. **Desktop tier needs a relay the operator runs.** Outbound-only from the
   desktop, end-to-end sealed, holds no credentials. The desktop's only
   dependency beyond the machine itself. The sandbox calls it over HTTPS; it
   installs nothing.

## Priorities

**P0: blocks any launch**
- The proxy with rules 1, 2, 3 and 6 enforced from the first commit, and a test
  that fails if a real credential is ever written into a box.
- The connect-screen sentence and the security-page paragraph for the
  subscription path.
- Name the two meanings of "device" in code and UI (decision 4).

**P1: the core**
- Credential at rest per machine: keychain or a 0600 file outside the data
  folder, plus a "forget now" action. Forget purges it from that machine; it does
  not revoke it at Anthropic, and the UI must say that. It also warns that the
  machine can no longer create or destroy that user's boxes.
- Secrets through an inherited pipe, stripped from the process environment at
  startup, with a test that greps the child's environment for the credential.
- Box identity: minted at creation, bound to one session, stored as a hash,
  revoked on destroy.
- Session tokens and per-turn tokens, distinct from the box identity.
- Turn pump inside the API process, with a single periodic tick. The worker
  process goes. Lease and single-flight stay as they are.
- Placeholder expiry enforced by the proxy, independent of turn end.
- Provider capability declaration: egress control, reachability from the proxy,
  TLS behaviour, auto-suspend. Capability never selects the credential mode,
  because there is only one.

**P2: the desktop tier**
- Single-user desktop engine: SQLite file, keychain for the credential, a local
  token for the CLI to reach the app on localhost. No accounts on desktop.
- Outbound relay and the desktop proxy (build order step 6), with the sealed
  frames described above.
- Desktop-side egress: the device allowlist for the relay and the provider.

**P3: the cloud tier's operations**
- Accounts and sign-in for cloud users, per user, not per org. Existing
  `src/auth/` can be kept minus org parts; WorkOS is an option, and it covers
  login only.
- Security page and breach plan, scoped to one machine and one credential rather
  than to a shared store.
- Per-placeholder and per-credential rate limits.
- Key rotation per machine, without downtime.
- Scoped session keys for sharing (decision 7).

**P4: later**
- A shared multi-tenant proxy, if the cost of idle machines ever forces it. That
  is boat's shape and it buys back a crown-jewel store.
- GitHub App installation tokens per session. The GitHub App is the operator's;
  users install it on their accounts. The installation token lives one hour.

## Missing from the earlier version

- **Terminal access.** The user runs `claude` in the sandbox from their own
  terminal. That needs an attach path (the existing `chat` and pty code, or SSH
  where the provider supports it). It must go through the control plane, not a
  raw shell, and it must not expose the credential.
- **Interactive sessions and approvals** need the box identity, since an
  approval is a call from the box to the control plane.
- **Lifecycle on InstaBox.** Auto-suspend pauses the box after 30 idle minutes on
  the free plan, and a waiting model call can look idle. A paid plan can turn it
  off. The relay and proxy must survive a pause, and a paused box must not leave a
  live placeholder.
- **Abuse of the subscription path.** A subscription has its own usage limits.
  Per-user rate limits must sit under the subscription's limits, or one user's
  runaway loop will lock out the rest. On the cloud tier each user has their own
  credential, so the limit is theirs; on a shared session it is the owner's, which
  is why decision 7 keeps the owner's exposure visible.
- **Sandbox image pinning.** Harness versions stay pinned in the base image.
  Upgrading Claude Code can change headless flags; treat it as a release.
- **Existing code that stays or goes**: the sandbox adapters and harness adapters
  stay. The proxy stays, and it is now the only path. The connector gateways go
  unless connectors move to per-session tokens. The worker process goes. The org
  model goes. `model_tokens` is replaced by the placeholder binding table.
- **Cost controls.** An idle box costs money on every provider. Every box needs a
  destroy path that does not depend on the credential, and a sweep that reports
  boxes it cannot reach.

## What changed in this revision

- The inherited credential mode is removed. One mode, proxy, every provider.
- The provider-capability table no longer selects a credential mode. Capability
  is an extra, never a reason to write the token into a box.
- "InstaBox's token is held by the proxy, which is the custody case this
  document was written to avoid" is deleted. That was backwards.
- The terms question is marked verified, with sources, and reframed from a launch
  gate into a recorded, mitigated exposure. The subscription stays.
- Boat's mechanisms are written in as rules: auth-header-only substitution, the
  credential choosing the host, renewals held behind the proxy, unproxiable
  credentials withheld, fail-closed with no fallback.
- Placeholders are bound to the box identity, one step past boat.
- Device identity is separated from session and per-turn tokens.
- Sharing becomes a scoped session key instead of a shared device.
- The cloud shape is reversed: a machine per customer, with the shared proxy as
  the later option. Multi-tenancy was boat's abstraction leaking into a design
  whose unit is a machine.
- Added the credential-at-rest, inherited-pipe and never-copy-a-login rules, the
  last two taken from how DuskBot handles the same problem.
- Build order now starts with the loopback proxy and the credential at rest,
  because both tiers share them.
- The SQLite/Postgres split gets a CI gate instead of a count of 29 spots.
