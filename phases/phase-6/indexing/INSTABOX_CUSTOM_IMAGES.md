# InstaBox: turning a pushed image into a snapshot

**Kind:** module
**Source:** [Custom images](https://instabox.sh/docs/machines/custom-images), [Snapshots](https://instabox.sh/docs/machines/snapshots), [OpenAPI](https://api.instabox.sh/v1/openapi.json), read 2026-12-02; `image/Dockerfile` on GitHub main (HEAD fe26280).
**Concerns:** the InstaBox publish route and credentials in P6.1 D4 and D7; P6.1 B-33, B-34, B-40.
**Verdict axis:** live
**Status:** draft

**Question:** How does InstaBox turn the service's Docker image into a snapshot that new machines start from, which credentials does that need, and what must stay out of it?

## Answer in plain language

InstaBox has an import command. It pulls a Docker or OCI image from a registry and saves it as a snapshot. New machines are then created from that snapshot and have the image's programs and files. The image must be linux/amd64 and must already be in a registry, because the import cannot read an image that exists only in local Docker. A private registry needs a username and a password; the password is used for the pull and is not kept in the snapshot. The `--no-entrypoint` flag imports the files without the unit that would run the image's default command. [S]

The service's worker needs to read snapshots by name and create and delete machines. Who may run the import itself is not settled in public documentation. The owner says it needs the image-write scope; the public OpenAPI lists that scope only for saving a snapshot from a machine and has no import route. [S][G]

## Why it matters for this project

This is the route for InstaBox in [P6.1](../PHASE6_P6.1_PREDEFINED_BASE_IMAGE.md) D4. It also decides D2: a snapshot saved from a signed-in machine carries the sign-ins, so the base image must come from the registry import and never from a machine that someone logged in to. [S]

## How it works

The operator builds the recipe for amd64 and pushes it to a registry. The operator runs the import with the image reference and the name `agentbase-<tag>`. InstaBox starts a throwaway builder machine, pulls the image there with Docker, lays the image's files over the machine's own, restarts the machine to check that it boots, saves a snapshot and deletes the builder. The worker later creates a machine by naming the snapshot. [S]

## Key findings and evidence

| Claim | Source |
|-------|--------|
| Import turns a registry image into a snapshot; works on every plan; takes a few minutes | Custom images [S] |
| Only linux/amd64; `EXPOSE` ports are not published | Custom images, Limits [S] |
| Pull needs a registry username plus a password from an environment variable or standard input; the password is not kept | Custom images, private image [S] |
| Image `ENTRYPOINT` and `CMD` run as the `instabox-image.service` unit, restarted on failure; `--no-entrypoint` leaves it out | Custom images [S] |
| Other flags: keep the builder, skip the restart check, a timeout (default 30 minutes), JSON output | Custom images, flags table [S] |
| Image files win over the machine's; image `ENV` reaches every session; the machine user is UID 1000, so an image user with that ID (such as `node`) is that user; `/etc/instabox/image.json` records reference, digest and config | Custom images, What a machine from an image has [S] |
| The throwaway builder counts while it runs; the free plan keeps 5 snapshots | Custom images; OpenAPI `quota_exceeded` text [S] |
| A snapshot saved from a machine holds `/data`, including saved sign-ins for gh, Claude, Codex, git and SSH | Snapshots [S] |
| Deleting a snapshot does not affect machines already made from it; delete needs the `images:delete` scope | Snapshots; OpenAPI delete route [S] |
| Scopes: `images:read` for reads, `images:write` for saving from a machine, `images:delete` for deletes; machines have `machines:read`, `machines:write`, `machines:delete` | OpenAPI scope enum and route text [S] |
| The recipe's base is `node:22-bookworm-slim`, whose `node` user has UID 1000 | `image/Dockerfile`; Docker Official Image convention (not checked here) [I] |

## Limits and unknowns

Nothing was imported. Open: which credential the import uses (B-33); whether the imported snapshot's size is locked and whether a plan size may be chosen at create (B-34); whether the builder counts against the one-sandbox free limit and so blocks an import while a sandbox exists (B-40); whether the image's `ENV` or user choices matter for the harness (B-39). [G]

## Research recommendation

**Recommendation:** adopt the registry import for the base snapshot, with `--no-entrypoint`, and never save the base snapshot from a machine.
**Considered:** build by hand on a machine and save it. Faster once, but saves sign-ins and cannot be reproduced.
**Why / consequences:** the image is reproducible and has no sign-ins. Cost: a registry and its pull credential (Q31).
**Do not copy:** the owner's statement that the importer needs the image-write scope, into any configuration, until B-33 is checked.

## Technical references

### Source documentation

See the Source line; all pages read 2026-12-02.

### File map

#### P0 — read first

| File / source | What question it helps verify |
|---------------|-------------------------------|
| [Custom images](https://instabox.sh/docs/machines/custom-images) | Import flow, flags, limits |
| [OpenAPI](https://api.instabox.sh/v1/openapi.json) | Scope enum and snapshot routes |

#### P1 — implementation detail

| File / source | When to open it |
|---------------|-----------------|
| [Snapshots](https://instabox.sh/docs/machines/snapshots) | Saved sign-ins, delete behavior |
| `src/sandbox/instabox.ts` on GitHub main | How the adapter passes the image name |

#### Skip

| Path / source | Why it is outside this question |
|---------------|---------------------------------|
| GPU and macOS machine pages | Not used |

### See also

[`IMAGE_REPLACEMENT_AND_CLEANUP.md`](IMAGE_REPLACEMENT_AND_CLEANUP.md) for deleting old snapshots. [P5.1 limits note](../../phase-5/indexing/PROVIDER_SANDBOX_COUNT_LIMITS.md) for the free-plan counts.
