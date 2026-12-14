# Hoplite: per-member subscriptions, a shared fallback, automations and GitHub access

**Kind:** module
**Source:** Hoplite public pages read 2026-12-02: [Pricing](https://hoplite.sh/pricing), [Changelog on hoplite.sh](https://hoplite.sh/changelog), [Changelog on hoplite.to](https://hoplite.to/changelog), [Connect a GitHub repository](https://hoplite.sh/product/repositories), [What should a cloud coding agent be allowed to access?](https://hoplite.sh/guides/what-should-a-cloud-coding-agent-be-allowed-to-access).
**Concerns:** the owner-stated Hoplite behaviors that P9.1 D3, D7 and D8 follow.
**Verdict axis:** dependency-candidate
**Status:** draft

**Question:** Which of the owner's Hoplite behaviors (subscription per member, an optional org-level subscription as fallback, then credits, a teammate's message on the sender's own subscription, GitHub access through a token minted per operation outside the sandbox) do Hoplite's public documents confirm?

## Answer in plain language

Three of the four are confirmed in the pages read. Members connect their own Claude or ChatGPT subscriptions, and a member can move a personal subscription to the workspace; owners and admins can reorder, remove or return workspace subscriptions. When one reaches its limit, the run continues on the next subscription from the same provider before keys or credits. Calls routed through a connected subscription or the member's own key do not use credits. GitHub access uses a GitHub App with chosen repositories, and agents get a short-lived, repository-scoped token that the raw sandbox shell does not hold. [S]

The fourth, that a teammate's message runs on the sender's own subscription, is confirmed in part. The changelog says scheduled wakes and followed-thread events run on the subscription of the person who scheduled them or the thread owner, "like their own messages", which supports the idea but is not a statement about a teammate's message in a shared thread. That part stays owner-stated. [S][G]

## Why it matters for this project

Hoplite's order for automations is the model for D7: the creator's eligible subscription, then a shared one, then credits. P9.1 recommends the same shape without the shared step until the terms question is answered, and puts an org API key where Hoplite puts credits. [I]

## How it works

A member connects a Claude subscription. When they run a thread, the run uses it. If they hit its limit, Hoplite tries another subscription from the same provider that the workspace holds, then a key or credits. For an automation the creator's eligible subscription comes first, then the shared one, then credits unless the org chose to ask first. [S]

## Key findings and evidence

| Claim | Source |
|-------|--------|
| Calls routed to a connected subscription or the user's own key do not use credits; sandboxes still count against the plan | [Pricing](https://hoplite.sh/pricing) [S] |
| Members can move a personal subscription to the workspace; owners and admins can reorder, remove or return workspace subscriptions; failover goes to the next subscription before keys or credits | [Changelog](https://hoplite.to/changelog), entry of Oct 27, 2026 [S] |
| Several personal subscriptions from one provider can be connected, in a chosen order | [Changelog](https://hoplite.to/changelog), entry of Oct 28, 2026 [S] |
| Automations use the creator's eligible subscription before a shared subscription or credits, and may ask first | [Changelog](https://hoplite.sh/changelog), entry of Nov 28 [S] |
| Scheduled wakes and followed-thread events use the linked subscription of the person who scheduled them or the thread owner | [Changelog](https://hoplite.sh/changelog) [S] |
| GitHub access needs the GitHub App on chosen repositories; the token is short-lived and covers only the project's repositories | [Connect a repository](https://hoplite.sh/product/repositories) [S] |
| The raw sandbox shell does not hold the App credential; first-party tools request a fresh token for each operation inside a trusted worker | [Access guide](https://hoplite.sh/guides/what-should-a-cloud-coding-agent-be-allowed-to-access) [S] |
| Team plans include per-seat concurrent sandboxes (150 per seat) | [Pricing](https://hoplite.sh/pricing) [S] |

## Limits and unknowns

Marketing and changelog pages only; no account was used. The terms under which Hoplite stores plan credentials were not read, so its behavior says nothing about whether storing them is allowed (B-60). [G]

## Research recommendation

**Recommendation:** adapt the order (creator, then shared, then credits) as personal, then org API key; defer the shared-subscription step; adopt the per-operation GitHub token idea as later work.
**Considered:** copying the shared-subscription step now, which waits on Q14.
**Why / consequences:** the payer is always a named person or the org's key. Cost: orgs without API credit have no fallback.
**Do not copy:** credits and seat pricing.

## Technical references

### Source documentation

See the Source line.

### File map

#### P0 — read first

| File / source | What question it helps verify |
|---------------|-------------------------------|
| [Changelog](https://hoplite.sh/changelog) | Automation order and scheduled wakes |
| [Access guide](https://hoplite.sh/guides/what-should-a-cloud-coding-agent-be-allowed-to-access) | GitHub token kept out of the shell |

#### Skip

| Path / source | Why it is outside this question |
|---------------|---------------------------------|
| Pricing tiers beyond the credit rules | No billing in P9.1 |

### See also

[`BOAT_MEMBERSHIP_MODEL.md`](BOAT_MEMBERSHIP_MODEL.md) for roles and sandbox privacy; [`CLAUDE_SUBSCRIPTION_TERMS_RISK.md`](CLAUDE_SUBSCRIPTION_TERMS_RISK.md) for the terms on stored plan tokens.
