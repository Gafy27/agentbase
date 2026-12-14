# E2B: building a template from the service's Dockerfile

**Kind:** module
**Source:** E2B docs: [base image](https://docs.e2b.dev/template/base-image), [defining a template](https://docs.e2b.dev/template/defining-template), [names](https://docs.e2b.dev/template/names), [manage](https://docs.e2b.dev/template/manage), [user and workdir](https://docs.e2b.dev/template/user-and-workdir), [V1 build deprecation](https://docs.e2b.dev/migration/v1-build-deprecation), [billing and limits](https://docs.e2b.dev/billing), read 2026-12-02.
**Concerns:** the E2B publish route and size variants in P6.1 D3, D4 and D7; P6.1 B-36, B-37, B-39.
**Verdict axis:** live
**Status:** draft

**Question:** How does E2B build a template from a Dockerfile or image, under what limits and name rules, and what must the recipe avoid?

## Answer in plain language

E2B starts sandboxes from templates. A template is built with the SDK's template builder. The builder can take a Dockerfile's text and convert it, or start from a registry image. CPU and memory are set when the template is built, so each size is its own build, which is why the service names E2B images with the size. The Dockerfile converter supports one stage only and turns `RUN`, `COPY`, `WORKDIR`, `USER`, `ENV` and `CMD` into builder steps. `ENV` applies at build time only, and `EXPOSE` and `VOLUME` are skipped. Templates have names that match a fixed pattern, can be listed and deleted by name, and can carry tags for versions. [S]

## Why it matters for this project

The recipe in the repository is a single-stage Dockerfile without `USER` or `ENV`, which fits the converter. E2B's size model is why [P6.1](../PHASE6_P6.1_PREDEFINED_BASE_IMAGE.md) D3 puts the size in the template name and why D4 asks for one build per size. [I]

## How it works

The operator runs a short build program that gives the builder the recipe's text and a name such as `agentbase-<tag>-2x4`, with CPU 2 and memory 4096 MiB. E2B builds it, using cached layers for later sizes of the same recipe. The adapter then creates a sandbox by naming the template. [S] This sequence follows the docs and was not run. [I]

## Key findings and evidence

| Claim | Source |
|-------|--------|
| Every template starts from a base image; the distribution is read from `/etc/os-release`; Debian and Ubuntu are supported; images with no identifiable distribution fail the build | Base image [S] |
| A custom registry image can be used as the base; the default sandbox base has Python, Node.js, git, curl, build tools and `gh` | Base image [S] |
| The Dockerfile converter supports `FROM`, `RUN`, `COPY`/`ADD`, `WORKDIR`, `USER`, `ENV`, `CMD`/`ENTRYPOINT`; skips `EXPOSE` and `VOLUME`; multi-stage is not supported | Base image, support table [S] |
| `ENV` set in the template definition is only available during the build | Defining a template, warning [S] |
| CPU and memory are set at build; a sandbox from `base` gets 2 vCPU and 512 MiB; same recipe at several sizes reuses cached layers | Base image, names [S] |
| Names are trimmed and lowercased, must match `^[a-z0-9-_]+$`, 1–128 characters; versions are better as tags than as names | Names [S] |
| Templates can be listed (with spawn count and last-spawned time) and deleted by id or name; delete returns whether it found one | Manage [S] |
| Hobby: up to 8 vCPUs and 8 GiB, 20 concurrent builds, build disk 10 GiB by default; paused sandboxes kept without limit | Billing and limits [S] |
| The older toml-and-Dockerfile build (V1) stopped working on 2026-08-01; the supported build is V2 (SDK builder or the `e2b template create` command, authenticated with the API key); V2 paths include `fromDockerfile()` and `fromImage()` for an image you build and push yourself | [V1 build system deprecation](https://docs.e2b.dev/migration/v1-build-deprecation) [S] |
| Default user in a template is `user` with home `/home/user` (not root as in Docker); the last user and workdir set in the template persist into the sandbox | [User and workdir](https://docs.e2b.dev/template/user-and-workdir) [S] |

## Limits and unknowns

Docs only; no build. Not established: whether the Node slim base meets E2B's package requirements (the docs name "required packages" without a list); which user runs the harness and whether global npm binaries are on its path (B-39); the effect of deleting a template on running or paused sandboxes (B-36); whether a `FROM` of a registry image is simpler than converting the Dockerfile. [G]

## Research recommendation

**Recommendation:** adapt: build one template per size with the Dockerfile converter, and check B-37 with one real build before relying on it.
**Considered:** start from the pushed registry image (one image for all providers, but E2B pulls it and needs a private registry credential); and use tags for the image version instead of names (E2B's own advice, but it would split from the other two providers' naming).
**Why / consequences:** names with the tag keep all providers aligned. Cost: more templates to clean (D7).
**Do not copy:** E2B's default base's contents as a substitute for the recipe.

## Technical references

### Source documentation

See the Source line.

### File map

#### P0 — read first

| File / source | What question it helps verify |
|---------------|-------------------------------|
| [Base image](https://docs.e2b.dev/template/base-image) | Dockerfile support, resources |
| [Names](https://docs.e2b.dev/template/names) | Name pattern and tags |

#### P1 — implementation detail

| File / source | When to open it |
|---------------|-----------------|
| [Manage](https://docs.e2b.dev/template/manage) | List and delete |
| [Billing and limits](https://docs.e2b.dev/billing) | Build and size ceilings |

#### Skip

| Path / source | Why it is outside this question |
|---------------|---------------------------------|
| Start commands and ready checks | The base image runs nothing at start |

### See also

[`IMAGE_REPLACEMENT_AND_CLEANUP.md`](IMAGE_REPLACEMENT_AND_CLEANUP.md) for deleting templates.
