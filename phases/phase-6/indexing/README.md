# Phase 6 research index

Status: **draft** (2026-12-02). Research only; nothing here is a design decision.

**Objective:** know how each of InstaBox, E2B and Daytona turns a Docker image or Dockerfile into a start image for sandboxes, what the docs require of the image, and what happens when an image is replaced or deleted, so the build, publish and cleanup flow in [P6.1](../PHASE6_P6.1_PREDEFINED_BASE_IMAGE.md) rests on documented behavior.

**Exit criteria:** an agent can name, per provider, the build or import route, its limits, the name rules, the delete route and its effect on existing sandboxes, each with a source and a date, and can list what was not verified.

**Locked defaults** (2026-12-02, owner, NAV-11 and t469u–t485u): one predefined base image with all tools and no sign-ins; selected by the spec's `image`, else `agentbase-<tag>`; InstaBox imports a pushed linux/amd64 image with no entrypoint; upgrades by bumping the tag.

**Open research:** P6.1 B-33–B-40; P3.1 B-26 (flow answered, size lock open as B-34).

**Entrypoints and reading order:** InstaBox, then E2B, then Daytona, then the replacement and cleanup synthesis.

**Research order:** official provider documentation on the live web, read 2026-12-02, plus the repository's `image/Dockerfile` and `src/sandbox/adapter.ts` on GitHub main (HEAD fe26280), read-only. No provider call was made, no image was built and no paid API was used.

| Note | Question | Status |
|------|----------|--------|
| [`INSTABOX_CUSTOM_IMAGES.md`](INSTABOX_CUSTOM_IMAGES.md) | How does InstaBox turn a pushed image into a snapshot, with which key scopes, and what stays in it? | **draft** (2026-12-02) |
| [`E2B_TEMPLATE_BUILD.md`](E2B_TEMPLATE_BUILD.md) | How does E2B build a template from a Dockerfile or image, under what limits and names? | **draft** (2026-12-02) |
| [`DAYTONA_SNAPSHOT_FROM_IMAGE.md`](DAYTONA_SNAPSHOT_FROM_IMAGE.md) | How does Daytona create a snapshot from an image or Dockerfile, with sizes, registries and inactivity? | **draft** (2026-12-02) |
| [`IMAGE_REPLACEMENT_AND_CLEANUP.md`](IMAGE_REPLACEMENT_AND_CLEANUP.md) | What happens to existing sandboxes when a provider image is replaced, deleted or goes inactive? | **draft** (2026-12-02) |
