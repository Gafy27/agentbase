# P9.1 Memberships: one person, several orgs, their own Claude subscription

Status: draft (architecture pass 1, 2026-12-02). Not reviewed. No D is BINDING. Gates Q52–Q64 open. Blockers B-59–B-67 open.
Revises (proposed, not edited there): [P1.4](../phase-1/PHASE1_P1.4_USERS_AND_AUTH.md) D2, D6 and Q19 (one user per org, API keys as machines); [P3.3](../phase-3/PHASE3_P3.3_CREDENTIALS.md) D4 (the sentence that an org-key session never uses a person's plan) and Q14; [P1.2](../phase-1/PHASE1_P1.2_STORAGE_AND_KEYS.md) D3 (org-only keys).
Extends: [P5.1](../phase-5/PHASE5_P5.1_SHARED_SANDBOXES.md) D1, D4 and L3 (who may use a shared sandbox, and what it may hold); [P8.1](../phase-8/PHASE8_P8.1_SANDBOX_PROVIDER_CONNECTIONS.md) D3 and Q49 (who manages provider connections); [P4.1](../phase-4/PHASE4_P4.1_CLI.md) (org and member commands). It edits none of them.
Depends on: [P1.3](../phase-1/PHASE1_P1.3_SESSION_API.md) for sessions and messages, [P2.1](../phase-2/PHASE2_P2.1_TURN_WORKER.md) for turns and leases.
Research: [what the code does today](indexing/CURRENT_CODE_STATE.md), [boat's membership model](indexing/BOAT_MEMBERSHIP_MODEL.md), [Hoplite's subscription model](indexing/HOPLITE_SUBSCRIPTION_MODEL.md), [Claude subscription terms risk](indexing/CLAUDE_SUBSCRIPTION_TERMS_RISK.md).

## Design explained

Today an organization has exactly one person in it, and that person is the owner. The person row names its org, so one person cannot belong to two. Organization API keys have no person behind them, so a session started with one has no subscription to run on and fails before a sandbox exists. This phase changes the shape: a person has one account and joins any number of orgs through a membership that carries a role. Every run is paid for by a named person. [pass 1]

Take Dana. She signs up and gets her account and a personal org where she is the owner. Alex, who owns Acme, creates a one-time invite code for the member role and gives it to her. She redeems it while signed in and Acme appears in her list. She switches to Acme and starts a session. Her message runs on her own Claude subscription inside a sandbox that only she can use. Her teammate Sam sees that the session exists and what it costs in usage, but cannot read it or prompt it. If Dana later leaves Acme, her keys stop working at once, her sessions stop, and her subscription stays hers, with Acme no longer able to reach it. [pass 1]

The design makes nine choices, one per item the owner listed. Each has options, costs, and one recommendation: the data model ([D1](#d1--accounts-orgs-and-a-membership-table)), roles ([D2](#d2--three-fixed-roles)), which credential pays ([D3](#d3--the-sender-pays-then-the-org-api-key-then-a-clear-failure)), API keys ([D4](#d4--every-key-has-a-creator-acts-as-them-and-expires)), sessions and sandboxes ([D5](#d5--a-session-is-private-to-its-creator-and-personal-logins-stay-out-of-shared-sandboxes)), the member lifecycle ([D6](#d6--invite-by-code-remove-by-membership-protect-the-last-owner)), unattended runs ([D7](#d7--an-unattended-run-names-the-person-who-owns-it)), security and the terms risk ([D8](#d8--membership-is-the-authorization-everything-else-follows-it)) and the build order ([D9](#d9--the-smallest-first-slice-then-four-more)). The recommendations follow the owner's two reference models, where public documents confirm them. [pass 1]

## Context and scope

The agentbase code on GitHub main (HEAD 4fedbf1, 2026-12-02 11:46 ART) confirms the owner's description of today's state. The person row holds a required, unique org id and has no role column. Org API keys have no person, no scope and no expiry, and today only the operator bootstrap command creates one. A session records its creating person, which is empty for an org key. The worker picks the subscription of that session creator, not of whoever sent the message, and a missing one fails the turn with "no subscription". Details and two small corrections are in the [code-state note](indexing/CURRENT_CODE_STATE.md). [pass 1]

The reference models come from the owner (t508u). Public vendor documents confirm most of them: boat's roles, key behavior, private and shared sandboxes and leaving members, and Hoplite's per-member subscription with a shared fallback and a GitHub App token minted per operation. Each claim is cited in its note. [pass 1]

In scope: the data model and its migration, roles, which credential pays, keys, session and sandbox ownership, the member lifecycle, unattended runs, the security and terms risk, and the build order. Out of scope: code, billing plans and wallets, single sign-on, groups inside an org, per-resource permissions, a web interface, and email verification (P1.4 leaves it out of v1). [pass 1]

## Goals and non-goals

**Goals**

- **G1 —** One account can belong to several orgs, each with a role. [pass 1]
- **G2 —** Every session and message names the person who pays for it. [pass 1]
- **G3 —** A key acts as its creator and never exceeds what that person may do now. [pass 1]
- **G4 —** Removing a member cuts their access in one step and leaves no key or running turn behind. [pass 1]
- **G5 —** A personal Claude login never enters a sandbox that another person can reach. [pass 1]

**Non-goals**

- Org plans, wallets, seat billing and spend caps. Account-wide keys that span orgs. Teams or groups. Per-agent or per-sandbox access lists (P5.1 Q25 stays open). Offering the subscription login to customers (P3.3 Q14 still gates it). A GitHub App (named in [D9](#d9--the-smallest-first-slice-then-four-more) as later work).

## Responsibilities and dependencies

| Part | Owns and hides | Caller-visible behavior | Depends on, and why |
|------|----------------|-------------------------|---------------------|
| Membership store | Who belongs to which org, with role and status | A person lists their orgs; an org lists its members | Postgres |
| Principal resolver | Turning a token or key into org, person and role | Every request carries all three, or is refused | Membership store, tokens, keys |
| Role gate | The permission table in D2 | A refused action says which role is needed | Principal resolver |
| Credential resolver | The order in D3 | A turn runs on one named credential or fails early with a reason | P3.3 vault, org credential |
| Key service | Creator, scope, expiry, revocation | Create, list and revoke keys | Principal resolver |
| Invite service | One-time codes | Create, list, revoke and redeem | Membership store |
| Audit log | An append-only record of access changes | Owners and admins read it | Postgres |
| Sandbox ownership | Who owns a sandbox and who may use it | A refusal names the rule | P5.1 records |

## Decisions and rationale

### D1 — Accounts, orgs and a membership table

Item 1, data model. A person has one account: email, password and their own stored subscriptions. An org has a name and its own agents, sessions, sandboxes, keys and connections. A membership joins them and carries a role (owner, admin or member), a status (active or removed), who invited them, and when they joined and left. A person has at most one active membership per org. A removed membership is kept, not deleted, so history and the audit log can still name the person. Signup still creates a personal org with the new person as its owner, so a person is never left with nowhere to work. Signing up with an invite code creates no personal org. Org names stay unique across the service in v1. [pass 1]

| Option | What it is | Gains | Costs |
|--------|-----------|-------|-------|
| A. Membership table | The person row loses its org; a join table holds org, role, status | One account in many orgs; one subscription follows the person; the shape boat and Hoplite use | Every query that read the person's org now reads a membership; a migration |
| B. Keep the org on the person and add a second table for extra orgs | Two sources of truth | Smaller first change | Two code paths forever; the role of the first org lives in another place |
| C. A separate account per org | The same email repeated in each org | No schema change to scope | A person logs in once per org and reconnects their subscription each time; defeats the goal |

**Recommendation: A.** Gate Q52. [pass 1]

Because a person can now belong to several orgs, a request needs an active org. A CLI token stores the org it is working in, set when the token is issued and changed by an org switch command. Requests do not carry an org header. This keeps the existing rule that every row is reached through one org (P1.2 L2). Q53 asks whether to use a per-request header instead. [pass 1]

The migration is additive and can be shipped in separate releases. Create the membership table and fill it from the person's current org, with the owner role. Give each token the org of its person. Make the principal resolver read memberships. Fill empty creators on sessions and keys with the org's one person, then require them. Drop the person's org column and uniqueness only after one release has run on memberships. Until the last step, rollback is a code change only. Old sessions made with an org key are credited to the org's owner; that attribution is approximate (B-65). [pass 1]

### D2 — Three fixed roles

Item 2, roles and permissions. Owners hold everything an admin holds, plus role changes and ownership. Admins run the org day to day. Members do their own work. [pass 1]

| Action | Owner | Admin | Member |
|--------|-------|-------|--------|
| List agents, sandboxes and members; read org settings | yes | yes | yes |
| Apply an agent (a new, content-hashed version) | yes | yes | yes (Q54) |
| Start a session, prompt and stop their own sessions | yes | yes | yes |
| See another person's session: status, agent, sandbox, usage | yes | yes | no |
| Read another person's session content | no | no | no (Q58) |
| Stop another person's session | yes | yes | no |
| Create or delete a personal sandbox | yes | yes | yes |
| Create or delete a shared sandbox | yes | yes | no |
| Connect or remove their own subscription | yes | yes | yes |
| Add or remove the org's own model API key | yes | yes | no |
| Add or remove sandbox provider connections (P8.1) | yes | yes | no |
| Create, list and revoke their own keys | yes | yes | yes |
| Revoke anyone's key | yes | yes | no |
| Invite a member, or revoke an invite | yes | yes, member role only | no |
| Remove a member | yes, anyone but the last owner | members only | no |
| Change a role, transfer ownership | yes | no | no |
| Read the audit log | yes | yes | no |
| Leave the org | yes, unless last owner | yes | yes |

| Option | Gains | Costs |
|--------|-------|-------|
| A. Owner, admin, member as above | Matches boat; small enough to review; every row has an owner | Fixed; an org cannot give one member one extra right |
| B. Owner and member only | Smallest | Every org chore needs the owner, and an owner who is away blocks the team |
| C. Custom roles or per-resource lists | Fits any org | Large to build and to explain; nothing here needs it yet |

**Recommendation: A.** Gate Q54. This answers P8.1 Q49 as a proposal: provider connections are managed by admins and owners, and by neither a member nor an API key. [pass 1]

### D3 — The sender pays, then the org API key, then a clear failure

Item 3, credentials. A run uses the first credential that exists, in this order. First, the sender's own Claude subscription, when it is connected and not expired. Second, the org's own model API key for that provider, which an admin or owner stored (it is held like the provider connections of P8.1: sealed in Postgres with the same vault, never shown again). If neither exists, the turn fails before any sandbox is created. The failure names the provider and says what to add, and says who may add the org key, so a member knows to ask an admin. [pass 1]

| Option | Order | Gains | Costs |
|--------|-------|-------|-------|
| A. Personal only | Sender's subscription | What the code does today | A teammate with no plan cannot run; unattended runs have no payer |
| B. Personal, then org API key | Sender, then the org's key | The sender pays by default; the fallback is an API key, which Anthropic's commercial terms cover | Orgs must buy API credit to cover members without a plan; whether an org paying for its own members counts as paying on end users' behalf is open (B-60) |
| C. Org credential first | Org key, then sender | Predictable org spend | The goal that the sender pays is lost; members' plans sit idle |
| D. Personal, then a shared subscription, then API key | Hoplite's order | Uses plans the team already pays for | A stored plan token used by several people is the pattern Anthropic's terms limit most (B-60, Q14); would need the owner's answer first |

**Recommendation: B.** Gate Q55. A shared subscription (D) is deferred and stays behind Q14. For Codex the personal path does not exist yet (P3.3 Q14), so the org's OpenAI key is the only way a Codex session can run. [pass 1]

The payer is the person who sent the message, not the person who created the session (the code uses the creator today). Messages therefore record their sender. In the first version a session accepts messages only from its creator ([D5](#d5--a-session-is-private-to-its-creator-and-personal-logins-stay-out-of-shared-sandboxes)), so the two are the same person and the harness's own saved conversation never changes accounts (B-59). Q56 asks whether a later version lets teammates prompt each other's sessions. [pass 1]

### D4 — Every key has a creator, acts as them, and expires

Item 4, API keys. A key records the person who created it and the org it was made in. When a request arrives with the key, the service acts as that person in that org. What the key may do is the smaller of two things: the key's own scopes, and what the creator's role allows at that moment. If the creator is demoted, their keys narrow at once. A key never manages members, other keys or provider connections, whatever the creator's role is. Every key expires. The default is 90 days and the longest allowed is 365, which is the boat maximum; the numbers are proposals. Keys are created, listed and revoked through the API and CLI, not only by the operator command. Each use updates a last-used time. [pass 1]

Scopes start with three names: read, run (sessions and messages) and write (agents and sandboxes). A fourth, manage, does not exist for keys. Scopes themselves ship after the first slice ([D9](#d9--the-smallest-first-slice-then-four-more)); until then a key holds everything its creator may do except management. [pass 1]

When the creator is removed from the org, or leaves, the org's keys they created are revoked in the same step. Keys of other orgs they belong to are unaffected, because a key belongs to one org. Existing keys are given the org's one person as creator at migration and an expiry 90 days later, so none lives forever. [pass 1]

| Option | Gains | Costs |
|--------|-------|-------|
| A. Org keys with no person (today) | Nothing to change | A session has no payer; a leaver's access cannot be cut |
| B. Keys that carry a creator and act as them (proposed) | One rule for people and machines; the payer is known | A CI key spends its creator's plan unless D7's option is set |
| C. B plus org-owned service keys that run only on the org credential | CI that does not depend on one person | A second kind of key to design; no person to hold accountable. Later work |

**Recommendation: B.** Gate Q57. This reverses the sentence in P3.3 D4 that an org-key session never uses a person's plan, and P1.4 D6's "keys stand in for no person". [pass 1]

### D5 — A session is private to its creator, and personal logins stay out of shared sandboxes

Item 5, sessions and sandboxes. A session belongs to its org and records its creator, who never changes. The creator reads its events, prompts it and stops it. Owners and admins see its status, agent, sandbox, timestamps and usage, and may stop it. Nobody else reads its content in v1. This matches boat's view-only access to another person's private sandbox (Q58). [pass 1]

A sandbox record gains an owner: a person for a personal sandbox, or no one for a shared sandbox that an admin created. Each session today gets its own machine, which is personal to its creator by construction, so the rules below bite only once the shared sandboxes of P5.1 are built (B-63). [pass 1]

| Credential the session uses | Personal sandbox of the same person | A shared sandbox | Another person's sandbox |
|-----------------------------|-------------------------------------|------------------|--------------------------|
| The sender's own subscription | allowed | refused, until the model proxy exists | refused |
| The org API key | allowed | allowed | refused |

How a session in a shared sandbox gets its token is the question the owner raised. There are two ways. Per-turn injection puts the token in the harness's command line and environment for that turn; the code does this today, and any other process on the same machine can read it, so it is fit only for a machine one person owns (B-62). The model proxy keeps the real token on the control plane and gives the sandbox only a placeholder (P3.3 D3), so a shared machine never holds a personal login. The recommendation: personal tokens use injection only on personal sandboxes, and a shared sandbox accepts a personal subscription only after the proxy is built. Until then it accepts org-key sessions only, the same trade boat describes when it tells teams to give shared agents the team's own model keys. [pass 1]

| Option | Gains | Costs |
|--------|-------|-------|
| A. Owner per sandbox; the rules in the table (proposed) | The privacy rule is checkable in one place; no user-facing mode | Shared sandboxes wait for the proxy to take personal logins |
| B. A private or shared flag set by the creator, flipped automatically when a personal login is injected (boat) | Flexible for the person | The flag can change under a running team; shared files appear and vanish |
| C. Proxy for everyone, no restriction | Simplest rule | Needs the proxy first, which is not built; blocks the first slice |

**Recommendation: A.** Gate Q58 (it also covers whether admins may read content). Option C is where A ends up once the proxy exists. [pass 1]

### D6 — Invite by code, remove by membership, protect the last owner

Item 6, member lifecycle. An admin or owner creates an invite: a one-time code with a role, a seven-day expiry and an optional note. It is shown once, stored only as a hash, listed with its status, and revocable. A signed-in person redeems it and becomes an active member. A person without an account may sign up with the code and gets no personal org. Admins can invite only members. [pass 1]

| Invite option | Gains | Costs |
|---------------|-------|-------|
| A. Invite by email | Familiar | Needs a mail sender, which v1 has not; email is unverified (P1.4), so a stranger could claim an invite meant for someone else (B-66) |
| B. One-time invite code (proposed) | No mail needed; whoever holds it is chosen by the inviter | A leaked code works once until it is revoked or expires |
| C. The owner adds an existing person by email | No code | The same unverified-email gap, and no consent from the person |

**Recommendation: B**, with email invites after verification exists. Gate Q59. [pass 1]

Removal and leaving have the same effects. The person's membership becomes removed. Their keys in this org are revoked. Their CLI tokens lose this org as active. A running turn is cancelled through the existing stop path, and their sessions are stopped. Their personal sandboxes are held for seven days, then destroyed unless an owner reassigns them. Shared sandboxes, agents and the org's own credentials stay with the org. Their subscription is not deleted, because it belongs to their account and may serve other orgs, but the credential resolver only reads it for an active member, so this org can no longer reach it. Schedules they own are paused ([D7](#d7--an-unattended-run-names-the-person-who-owns-it)). The org's invites that they created are revoked. [pass 1]

Boat sends a leaver's sandboxes back to their personal billing. That does not copy here, because the machine lives in the org's account at the sandbox provider (P8.1), and agentbase cannot move it into another account (B-64). The options are below. [pass 1]

| Leaver's sandbox option | Gains | Costs |
|-------------------------|-------|-------|
| A. Hold seven days, then destroy unless an owner reassigns (proposed) | No orphan machines or provider bills | Files are lost without an owner's action |
| B. An owner takes it over, kept private until emptied | No file loss | Another person inherits a machine that may hold the leaver's work |
| C. Move it to the leaver's personal org | Matches boat's wording | Not possible across provider accounts |

**Recommendation: A.** Gate Q60. [pass 1]

Last-owner protection: an org always has an active owner. Removing, demoting or leaving as the last owner is refused with a message to promote another person first. An owner hands over by promoting another person, then leaving or being demoted. Deleting an org is not in v1. [pass 1]

### D7 — An unattended run names the person who owns it

Item 7, scheduled and CI runs. Every run has a run-as person. A human at a terminal is the sender. A run started by a key is run as the key's creator. A scheduled run is run as the person who created the schedule; there is no scheduler in the code yet, so this fixes the rule for when one is built. The credential order is D3's. When that person leaves, their keys are revoked and their schedules are paused, not deleted. A paused schedule shows who must act, and an owner or admin can take it over, which changes the run-as person to them. Nothing switches silently to another person's plan. [pass 1]

| Option | Gains | Costs |
|--------|-------|-------|
| A. Run as the creator; leaving pauses (proposed) | Predictable; the payer is always a person who agreed | CI stops when its owner leaves, until someone takes it over |
| B. Fall back to the org API key when the creator is gone | CI keeps running | Spend moves to the org without anyone choosing it |
| C. Run only on the org credential | No dependence on a person; the cleanest under Anthropic's terms | Needs the org-owned key kind and an org API key; ignores the owner's "pay with their own subscription" goal for unattended work |

**Recommendation: A**, plus one explicit switch per key or schedule, "bill the org first", that an admin may set. It reverses the order of D3 for that key only. Hoplite's public changelog shows the same order for automations: the creator's subscription, then a shared one, then credits. Gate Q61. [pass 1]

### D8 — Membership is the authorization; everything else follows it

Item 8, security and compliance. Stored tokens stay as they are: Claude tokens sealed with the vault, org and provider keys sealed the same way, nothing in clear in Postgres, events or errors (P3.3 D6, P8.1 D10). Revocation follows membership, not copies: the resolver checks an active membership on every request, key use and turn start, so no token or key outlives a removal. A one-year subscription token is never copied into an org. [pass 1]

An append-only audit log records who did what to access: invites and redemptions, role changes, removals and departures, key creation and revocation, provider connection and org credential changes, subscription connect and disconnect, and which credential kind paid for each turn. It records the actor, the org, the target and the time, and never a secret. Owners and admins read it. The retention period is Q62. [pass 1]

The terms risk is flagged here, not decided, and is not legal advice. Anthropic's consumer terms bar access "through automated or non-human means, whether through a bot, script, or otherwise" except where Anthropic explicitly permits it. Its Claude Code documents describe a one-year token for CI and scripts, say that plan limits "assume ordinary, individual usage", and say that developers may not "collect, store, or intermediate Claude.ai credentials". Many parallel or unattended sandboxes on one person's plan is the pattern most likely to fall outside that. The proposed mitigation is a cap on concurrent turns per personal subscription, a visible rate-limit error that does not retry in a loop, and a recommendation that unattended work uses the org API key. The cap's value is unmeasured (B-61). Gate Q63. The legal question stays with P3.3 Q14 and B-20. [pass 1]

A GitHub token for the harness is personal in the same way as a subscription (P3.3 D5). Hoplite mints a short-lived GitHub App token per operation outside the sandbox. That would fit here later, and nothing in this phase depends on it. [pass 1]

### D9 — The smallest first slice, then four more

Item 9, build order. Each slice ships alone and leaves the system working. [pass 1]

| Slice | Contents | Result |
|-------|----------|--------|
| 1 | The membership table with a role, filled from today's people as owners; each token stores its active org and the principal resolver reads memberships; the session's creator and each message's sender are never empty; keys carry their creator, act as them and expire, with commands to create, list and revoke them; legacy keys backfilled | A session started with a key runs on its creator's plan instead of failing; one account can hold more than one membership once a second org exists |
| 2 | Org create and switch; invite codes; member list; the role gate for admin and member; remove and leave; last-owner protection; key revocation on removal; a minimal audit log | A team can work in one org |
| 3 | The org's own model API key and the credential order; role-gated provider connections (P8.1) | A member without a plan can run on the org's key |
| 4 | Sandbox owner and the private and shared rules; personal tokens into shared sandboxes only through the model proxy (needs P5.1 code and P3.3 D3) | Shared sandboxes hold no personal login |
| 5 | Key scopes; schedules with a run-as person; the concurrency cap; later, shared subscriptions (if Q14 allows), email invites, the GitHub App | Unattended work and the long tail |

**Recommendation:** ship slice 1 first; its only new commands are the key commands, and org create and switch come with slice 2. Gate Q64 asks whether the owner accepts that order. [pass 1]

## Invariants

- **L1 —** A request is acted on only with an active membership in the org it names, checked on that request. [pass 1]
- **L2 —** Every session and every message records a person, and the payer is one of them. [pass 1]
- **L3 —** A personal subscription token is never placed where another person's process can read it. [pass 1]
- **L4 —** An org has at least one active owner at all times. [pass 1]
- **L5 —** No secret value is written to the audit log, an event, an invite record or an error. [pass 1]

## Unresolved questions and blockers

| Id | Assumption or unknown | Source or evidence gap | Affected decision / blocked work | Resolution needed |
|----|-----------------------|------------------------|----------------------------------|-------------------|
| Q52 | A membership table; a person in many orgs; signup creates a personal org unless an invite code is used (proposed); or keep one org per person, or one account per org | Owner goal: one login, several orgs; P1.4 Q19 left this open | D1 | Owner gate: A table; B two sources; C account per org |
| Q53 | A CLI token stores the active org, changed by a switch command (proposed), or each request names the org in a header | The header lets a script pick an org per call; the token form keeps one rule for every query | D1 | Owner gate: A token; B header; C both |
| Q54 | Owner, admin and member with the table in D2, members may apply agents (proposed); or only admins apply agents | Agents are versioned by content, so an apply is easy to undo; they name credential secrets by reference only | D2 | Owner gate: A members apply; B admins only |
| Q55 | Order: sender's subscription, then the org's API key, then fail (proposed); or add shared subscriptions (Hoplite's order) | Q14 legal gate; an API key falls under commercial terms | D3 | Owner gate: A personal then org key; B personal only; C org key first; D add shared subscription after Q14 |
| Q56 | The sender pays, and in v1 only the creator prompts a session (proposed); or teammates may prompt each other's sessions, each on their own plan | Allowing it needs B-59 answered | D3, D5 | Owner gate: A creator only; B anyone with access |
| Q57 | Keys carry a creator, act as them, expire in 90 days by default (365 at most), never manage members or connections (proposed); later org-owned service keys | boat's key maximum is 365 days, from its public docs | D4 | Owner gate: A this rule; B also org-owned keys now; C other expiry numbers |
| Q58 | A sandbox has an owner or none; personal logins only in personal sandboxes until the proxy exists; admins see status and usage but not content (proposed) | boat shows others usage, not a shell or prompts, on a sandbox with a login | D5 | Owner gate: A this rule; B a private or shared flag; C admins may read content |
| Q59 | Invite by one-time code, seven-day expiry (proposed); or email invites | Email is unverified and v1 has no mail sender | D6 | Owner gate: A code; B email after verification; C both |
| Q60 | A leaver's sandboxes are held seven days, then destroyed unless an owner reassigns them (proposed) | Provider accounts cannot be moved between orgs | D6 | Owner gate: A hold and destroy; B owner takes over; C other hold period |
| Q61 | An unattended run is run as its key's or schedule's creator, pauses when they leave, and an admin may set "bill the org first" (proposed) | Hoplite's public changelog orders creator, shared, credits | D7 | Owner gate: A this; B fall back to the org key silently; C org credential only |
| Q62 | An audit log of access changes and the paying credential kind per turn, kept one year (proposed) | No number is documented anywhere for this | D8 | Owner gate: A one year; B other period; C no log in v1 |
| Q63 | Cap concurrent turns per personal subscription at a value the owner sets (placeholder: 3) and ask for an org key for unattended work (proposed); or no cap | Anthropic's limits assume ordinary individual use; no number is documented (B-61) | D8 | Owner gate: A cap; B no cap; C cap unattended runs only |
| Q64 | Build in the order of D9, starting with slice 1 (proposed) | The slices depend on P5.1 and P3.3 D3 only from slice 4 | D9 | Owner gate: A this order; B put org key first; C another order |
| B-59 | Whether Claude Code keeps a saved conversation when it is resumed under a different account's token | Not documented in the pages read | D3, Q56 | Claude Code docs or one test |
| B-60 | Whether Anthropic allows a service to hold a member's plan token and run unattended or parallel turns on it, whether a shared plan token is allowed, and whether an org's API key may pay for its members | Consumer and Claude Code legal pages read 2026-12-02; no written confirmation | D3, D7, D8, Q14 | Written answer from Anthropic (extends P3.3 B-20); include whether an org's own API key may pay for its members |
| B-61 | How many concurrent Claude Code sessions a Pro or Max plan sustains | Anthropic documents no number | Q63 | A measurement or an Anthropic statement |
| B-62 | The stand-in injection puts the token on the harness command line, readable by other processes on the same machine; the model proxy is not built | `src/worker/turn.ts` comment says so | D5 | P3.3 D3 built, or the rule in D5 enforced |
| B-63 | Sandbox records (P5.1) are not in the code; the schema has only per-session machines | Schema and CLI comment read at HEAD 4fedbf1 | D5, slice 4 | P5.1 implemented |
| B-64 | A sandbox lives in the org's provider account and cannot be given to another account | Provider docs on transfer were not read | D6, Q60 | Per-provider docs |
| B-65 | Past sessions and keys with no creator are credited to the org's one person | Approximate; no production data is known | D1, D4 | Check live data before migrating |
| B-66 | Email is unverified, so an email-addressed invite is unsafe | P1.4 leaves verification out of v1 | D6, Q59 | Verification built, or codes used |
| B-67 | Where the org's own model API key is stored and entered; P3.3 says operators write secrets into a secret manager | P8.1 D1 gives a sealed-in-Postgres path for provider keys | D3 | Owner's answer: reuse the P8.1 path for model keys |

## Relevant cross-cutting concerns

**Privacy.** Prompts and tool output are the creator's. Admins see metadata and usage only, which Q58 lets the owner change. **Terms.** The one-person-one-plan rule keeps the design near the way Anthropic's documents describe sign-in, but parallel and unattended runs on a personal plan may still fall outside consumer terms; this is a risk, not a ruling, and not legal advice. **Migration.** The first slice touches the principal that every request uses, so it needs its own tests before the second slice. **Abuse.** Invite codes and keys are bearer secrets and are treated like keys: shown once, hashed, expiring and revocable. **Compatibility.** The CLI's saved token keeps working after migration, because each token is given its person's org. [pass 1]

## Changelog

| Pass | Date | Status | Ids | Change | Rejected | Picked by |
|------|------|--------|-----|--------|----------|-----------|
| 1 | 2026-12-02 | draft | G1–G5, D1–D9, L1–L5, Q52–Q64, B-59–B-67 | New phase: memberships for users, orgs and accounts. Revises P1.4 D2, D6 and Q19, P3.3 D4 and P1.2 D3 as proposals, and extends P5.1, P8.1 and P4.1, without editing them | D1: one account per org, which repeats login and subscription per org. D3: a shared-subscription fallback in v1, which waits on Q14. D4: keys with no person, which leave no payer. D5: a creator-set private flag, which can change under a running team. D6: email invites, which need verification, and moving a leaver's sandbox to their personal org, which no provider allows. D7: a silent fallback to the org key | owner, t508u (design memberships; boat and Hoplite as references); the order, defaults and numbers in D2–D9 proposed by designer, not reviewed |
