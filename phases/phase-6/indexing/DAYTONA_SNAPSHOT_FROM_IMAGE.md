# Daytona: creating a snapshot from the service's image

**Kind:** module
**Source:** Daytona docs: [Snapshots](https://www.daytona.io/docs/en/snapshots/), [Sandboxes](https://www.daytona.io/docs/en/sandboxes/), read 2026-12-02.
**Concerns:** the Daytona publish route and size in P6.1 D4 and D7; P6.1 B-36, B-38, Q32.
**Verdict axis:** live
**Status:** draft

**Question:** How does Daytona create a snapshot from an image or Dockerfile, how are its size and registry set, and when does a snapshot stop being usable?

## Answer in plain language

Daytona builds a snapshot from a registry image or from a Dockerfile, and sandboxes are created from the snapshot by name. The image reference must carry a tag or digest, and `latest`, `lts` and `stable` are refused. A private registry is added in Daytona before use. CPU and memory appear as options of snapshot creation, so each size is likely its own snapshot. A snapshot that nobody uses for two weeks becomes inactive and is unavailable for new sandboxes until it is activated. A deleted snapshot cannot be recovered. [S]

## Why it matters for this project

Two weeks of inactivity is shorter than a release cycle, so the current tag on a rarely used provider can go inactive and make the next create fail (P6.1 B-36). The docs also resolve part of [P1.1](../../phase-1/PHASE1_P1.1_AGENT_SPEC.md) B-14: size belongs to the snapshot, not to the create call, as far as the pages show. [I]

## How it works

The operator pushes the amd64 image to a registry, adds the registry in Daytona if it is private, and creates a snapshot named `agentbase-<tag>` from the image reference with the CPU and memory wanted. Daytona pulls the image and the snapshot moves through its states to active. The adapter creates a sandbox by naming the snapshot. [S] Not run. [I]

## Key findings and evidence

| Claim | Source |
|-------|--------|
| Snapshots can be created from an image or Dockerfile, from a sandbox, or as warm pools | Snapshots [S] |
| The image must include a tag or digest; `latest`, `lts`, `stable` are not supported | Snapshots, create from an image [S] |
| Snapshot creation takes CPU and memory options (the CLI example sets 2 and 4) | Snapshots, CLI example [S] |
| Local images must be built for AMD64; a Dockerfile can be passed with a `--dockerfile` option and its `COPY` and `ADD` are added to the context | Snapshots, local images [S] |
| Private registries: Docker Hub, Google Artifact Registry, GitHub Container Registry, and Amazon ECR are added under Registries first | Snapshots, private registries [S] |
| Linux VM snapshots can only come from an image reference; Dockerfile builds fail for them. The default snapshots are container class: small, medium and large | Snapshots [S] |
| Snapshots become inactive after 2 weeks unused; inactive snapshots are unavailable for new sandboxes and need activation; delete cannot be undone and removes warm pools | Snapshots, activate, deactivate, delete [S] |
| States include Pending, Pulling, Active, Inactive and Removing | Snapshots, states table [S] |
| The pages name the SDK `@daytona/sdk` with a `v0` namespace and the CLI `daytona-v0` | Snapshots code samples [S]; the repository imports `@daytonaio/sdk` (B-38) |

## Limits and unknowns

Docs only. Not established: whether a sandbox created from a snapshot may override its CPU and memory; what a delete, deactivation or inactivity does to sandboxes already made (B-36); name rules (B-35); whether the package naming differs from the repository's (B-38); account limits (P5.1 B-31). [G]

## Research recommendation

**Recommendation:** adapt: one snapshot per tag at one size to start (Q32), created from the pushed image, and an operator reminder to keep the current snapshot in use within two weeks or activate it.
**Considered:** create from the Dockerfile with `--dockerfile`. It skips the registry for Daytona, but splits the build path from the other two providers.
**Why / consequences:** the same pushed image feeds InstaBox and Daytona. Cost: a registry credential in Daytona.
**Do not copy:** the default snapshots' contents as a substitute for the recipe.

## Technical references

### Source documentation

See the Source line.

### File map

#### P0 — read first

| File / source | What question it helps verify |
|---------------|-------------------------------|
| [Snapshots](https://www.daytona.io/docs/en/snapshots/) | Create, activate, deactivate, delete |

#### P1 — implementation detail

| File / source | When to open it |
|---------------|-----------------|
| [Sandboxes](https://www.daytona.io/docs/en/sandboxes/) | Auto-stop and states |
| `src/sandbox/daytona.ts` on GitHub main | The package the adapter imports |

#### Skip

| Path / source | Why it is outside this question |
|---------------|---------------------------------|
| Warm pools, Docker-in-Docker snapshots | Not used |

### See also

[`IMAGE_REPLACEMENT_AND_CLEANUP.md`](IMAGE_REPLACEMENT_AND_CLEANUP.md) for the inactivity effect.
