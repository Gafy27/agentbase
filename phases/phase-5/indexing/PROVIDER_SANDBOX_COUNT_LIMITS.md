# Provider limits on sandbox count and whether a machine per session fits

**Kind:** synthesis
**Source:** [InstaBox OpenAPI](https://api.instabox.sh/v1/openapi.json), [E2B billing and limits](https://docs.e2b.dev/billing), read 2026-12-02.
**Concerns:** the motivation for shared sandboxes and the risk of the ephemeral default (P5.1 Context, B-31).
**Verdict axis:** live
**Status:** draft

**Question:** How many sandboxes can an account hold on each provider's entry plan, and does one machine per session fit those limits?

## Answer in plain language

Not on InstaBox's free plan, and only for a few chats on E2B Hobby. InstaBox's free plan allows one sandbox in any state, running or paused. So a second concurrent chat with its own machine cannot be created there. E2B Hobby allows 10 sandboxes running at once and creates one per second. Daytona's limits were not read. A shared sandbox fits all of them because several sessions use one machine. [S]

## Why it matters for this project

The ephemeral default creates one machine per session. On InstaBox free, the second session fails at create. That makes named sandboxes more than a cost feature: they are the only way to run more than one chat there. It also puts a floor under B-31: Daytona must be checked before the design promises that ephemeral sessions scale. [I]

## How it works

A developer on the InstaBox free plan applies a sandbox named `shared-dev`, and two agents name it. The first session creates the one allowed machine. The second session resumes or reuses it. Without a name, the second session would ask for another machine and the provider would refuse. [I, hypothetical]

## Key findings and evidence

| Provider | Limit | Source |
|----------|-------|--------|
| InstaBox free | One sandbox in any state; five snapshots; a throwaway builder machine for an image import counts while it runs | OpenAPI `quota_exceeded` text (free: 1 sandbox in any state, stopped and paused included; 5 snapshots; Pro 500; Builder 1000); [custom images](https://instabox.sh/docs/machines/custom-images) [S] |
| InstaBox paid | Pro 500 sandboxes, Builder 1000 | OpenAPI `quota_exceeded` text [S] |
| E2B Hobby | 10 concurrent sandboxes, 1 per second creation, 1 hour maximum continuous runtime, paused sandboxes kept without limit | [Billing and limits](https://docs.e2b.dev/billing) [S] |
| E2B Pro | 100 to 1,100 concurrent sandboxes, 5 per second, 24 hours continuous runtime | same [S] |
| Daytona | Not read | [G] |

## Limits and unknowns

Plan tables change. These were read on 2026-12-02 and are not a contract. Daytona's limits are unread. Which plan the service will run on is unknown. [G]

## Research recommendation

**Recommendation:** adapt: keep the ephemeral default, document that it needs a plan allowing as many machines as concurrent chats, and point InstaBox free users to named sandboxes.
**Considered:** make named sandboxes the only mode. It removes the plan problem but forces every user to apply a sandbox before a first chat.
**Why / consequences:** a clear refusal message when a provider's count limit is hit would help; that is a build detail, not decided here.
**Do not copy:** any number above into code. Read limits from the plan at deploy time.

## Technical references

### Source documentation

See the Source line.

### File map

#### P0 — read first

| File / source | What question it helps verify |
|---------------|-------------------------------|
| [E2B billing and limits](https://docs.e2b.dev/billing) | Concurrent sandboxes and creation rate |
| [InstaBox OpenAPI](https://api.instabox.sh/v1/openapi.json) | Free-plan sandbox and snapshot counts |

#### Skip

| Path / source | Why it is outside this question |
|---------------|---------------------------------|
| Pricing per second | Cost, not count |

### See also

[`CONCURRENT_PROCESSES_PER_PROVIDER.md`](CONCURRENT_PROCESSES_PER_PROVIDER.md) for whether sharing works. [P6.1 InstaBox note](../../phase-6/indexing/INSTABOX_CUSTOM_IMAGES.md) for the snapshot count.
