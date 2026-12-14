# Replacing and deleting provider images: effects on existing sandboxes

**Kind:** synthesis
**Synthesizes:** [`INSTABOX_CUSTOM_IMAGES.md`](INSTABOX_CUSTOM_IMAGES.md), [`E2B_TEMPLATE_BUILD.md`](E2B_TEMPLATE_BUILD.md), [`DAYTONA_SNAPSHOT_FROM_IMAGE.md`](DAYTONA_SNAPSHOT_FROM_IMAGE.md)
**Source:** the three notes above; provider docs read 2026-12-02.
**Concerns:** upgrade, rollback and cleanup in P6.1 D5–D7; P6.1 B-36.
**Verdict axis:** proposal
**Status:** draft

**Question:** When the service moves to a new image tag and later removes an old image, what happens to sandboxes that already exist on each provider, and what can an operator delete safely?

## Answer in plain language

Only InstaBox documents it: deleting a snapshot does not affect machines already made from it. E2B and Daytona say nothing on that point in the pages read, so the service must not assume it. Daytona adds a second risk: snapshots become inactive after two weeks unused, and inactive ones cannot start new sandboxes. The safe rule is therefore to delete an image only when no live sandbox row records its tag, and to keep the previous tag for rollback. [S][I]

## Why it matters for this project

P6.1 D6 says existing sandboxes keep their image, and L3 says the service never changes an instance's image. Those hold inside the service. Whether a provider keeps a running or paused machine intact after its source image is deleted is a provider fact that is only proven for InstaBox. [I]

## How it works

The operator bumps the tag from A to B after publishing B everywhere. New instances use B. Sandboxes made on A keep A, because the row recorded it. A month later the operator lists live rows by recorded tag. If none records A, the operator deletes A on each provider: the InstaBox snapshot (delete scope), the E2B templates for every size (by name), the Daytona snapshot. Tag A stays until then, so setting the tag back to A is a working rollback. [I, hypothetical]

## Key findings and evidence

| Provider | Delete route | Effect on existing sandboxes | Other lifecycle |
|----------|--------------|------------------------------|-----------------|
| InstaBox | Delete snapshot by name or id; needs the delete scope | Not affected [S] | Free plan keeps 5 snapshots, so current, previous and next must fit with any others; data is cleaned up once no machine needs it [S] |
| E2B | Delete template by name or id through the SDK | Not stated [G] | Listing shows spawn count and last-spawned time, useful to find unused ones; the plan has no stated limit on the number of templates in the pages read [S] |
| Daytona | Delete snapshot; cannot be recovered; also deletes its warm pools | Not stated [G] | Inactive after two weeks unused; activate to reuse; inactive snapshots are unavailable for new sandboxes [S] |

## Limits and unknowns

Nothing was deleted or tested. The E2B and Daytona effect on existing sandboxes is open (B-36). The same blocker covers whether a paused named sandbox on Daytona or E2B can resume after its image is deleted. A test needs a throwaway sandbox on each provider. [G]

## Research recommendation

**Recommendation:** adopt the rule of keeping the current and previous tag, deleting only tags that no live row records, and treating E2B and Daytona deletes as risky until B-36 is tested.
**Considered:** delete on every release. It saves quota but breaks rollback and may break live sandboxes.
**Why / consequences:** a little quota is spent on one extra tag. Cost: a manual step (Q34).
**Do not copy:** the idea that a provider keeps a machine alive after its image is deleted, except where the docs say so.

## Technical references

### Source documentation

Pages in the three module notes.

### File map

#### P0 — read first

| File / source | What question it helps verify |
|---------------|-------------------------------|
| [InstaBox snapshots](https://instabox.sh/docs/machines/snapshots) | Delete does not affect machines |
| [Daytona snapshots](https://www.daytona.io/docs/en/snapshots/) | Inactivity and delete |

#### Skip

| Path / source | Why it is outside this question |
|---------------|---------------------------------|
| Billing detail per second | Cost is not the question here |

### See also

[P5.1](../../phase-5/PHASE5_P5.1_SHARED_SANDBOXES.md) D6 for when a named sandbox is destroyed.
