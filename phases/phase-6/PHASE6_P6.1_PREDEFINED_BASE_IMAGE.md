# P6.1 Predefined base image: one image with everything installed, built and published per provider

Status: draft (architecture pass 1, 2026-12-02). Not reviewed. No D is BINDING. Gates Q31–Q35 open. Blockers B-33–B-40 open.
Extends: [P3.1](../phase-3/PHASE3_P3.1_SANDBOX_ADAPTERS.md) D1 (one pinned base image) and B-26 (the InstaBox build flow), [P1.1](../phase-1/PHASE1_P1.1_AGENT_SPEC.md) D7 (the image field), [P1.2](../phase-1/PHASE1_P1.2_STORAGE_AND_KEYS.md) D6 (the sandbox record), [P3.3](../phase-3/PHASE3_P3.3_CREDENTIALS.md) (tokens injected at run time).
Depends on: [P5.1](../phase-5/PHASE5_P5.1_SHARED_SANDBOXES.md) for the sandbox record that remembers its image.
Research: [InstaBox custom images](indexing/INSTABOX_CUSTOM_IMAGES.md), [E2B template build](indexing/E2B_TEMPLATE_BUILD.md), [Daytona snapshot from image](indexing/DAYTONA_SNAPSHOT_FROM_IMAGE.md), [image replacement and cleanup](indexing/IMAGE_REPLACEMENT_AND_CLEANUP.md).

## Design explained

Every sandbox starts from one image that the service owns. The image already holds Claude Code, Codex, git, the GitHub CLI and the small tools the adapter's shell lines need. It holds no sign-in of any kind, because credentials reach a session at run time through the model proxy ([P3.3](../phase-3/PHASE3_P3.3_CREDENTIALS.md)). A new sandbox therefore starts in seconds and needs no install step. [pass 1]

An operator builds the image once, for linux/amd64, from the recipe in the service's repository. The operator pushes it to a registry, then publishes it on each provider under the name `agentbase-<tag>`: an InstaBox snapshot imported from the registry, an E2B template built from the recipe, and a Daytona snapshot created from the image. The service learns which image to use from one setting, the image tag. A sandbox spec or record that names its own `image` overrides it. [pass 1]

For example, the operator cuts tag `2026-12-a`. After the image exists on every provider, the operator sets the tag and restarts the workers. A new chat on E2B asks for the template `agentbase-2026-12-a-2x4` (E2B variants carry CPU and memory in the name). A chat that was already running keeps the older image, because the sandbox row recorded the tag when its machine was created. A month later the operator deletes the old snapshots that no live sandbox uses. [pass 1]

## Context and scope

Passes of P3.1 already state that the service owns one pinned base image and that a repository file builds it. This phase adds the publishing flow, the selection rule and the lifecycle, and it records what each provider's documentation says (read 2026-12-02, linked in the research notes). Nothing was built or published, and no provider was called. [pass 1]

In scope: the image's contents and boundary, naming and selection, the per-provider build and publish flow, upgrades, cleanup. Out of scope: how a custom `image` is built by a user, the harness versions to pin (kept in the recipe), the credentials themselves, and CI design beyond Q33. [pass 1]

## Goals and non-goals

**Goals**

- **G1 —** Every sandbox starts from an image with all tools installed and no sign-in, so a session never installs software. [pass 1]
- **G2 —** One setting, the image tag, chooses the image on all providers. [pass 1]
- **G3 —** An upgrade never changes a sandbox that already exists. [pass 1]
- **G4 —** An operator can follow one documented flow per provider to publish, verify and clean up. [pass 1]

**Non-goals**

- Automatic image rebuilds. A per-agent or per-session image build. Baking a customer's code or secrets into the image. Windows, macOS or GPU images. An in-sandbox package install for agents.

## Responsibilities and dependencies

| Part | Owns and hides | Caller-visible behavior | Depends on, and why |
|------|----------------|-------------------------|---------------------|
| Image recipe | Packages, harness pins, no sign-ins | One file in the repository that builds the same image everywhere | None |
| Operator flow | Build, push, publish, check, clean up | A sandbox image named `agentbase-<tag>` exists on each provider | Registry, provider accounts |
| Image name resolver | `image` if set, else `agentbase-<tag>` (plus size suffix on E2B) | Returns the provider image name for a new instance | [P1.1](../phase-1/PHASE1_P1.1_AGENT_SPEC.md) D7 |
| Sandbox record | The tag actually used at create | Never changes after create | [P5.1](../phase-5/PHASE5_P5.1_SHARED_SANDBOXES.md) D1 |
| Adapter | Passing the name to the provider | Fails with a clear error when the image is missing | [P3.1](../phase-3/PHASE3_P3.1_SANDBOX_ADAPTERS.md) |

## Decisions and rationale

### D1 — One predefined image with everything a session needs

The image is built from one recipe in the repository, based on the official Node 22 Debian slim image. It holds the two harnesses at pinned versions (Claude Code and Codex), git, the GitHub CLI, curl, jq and ripgrep, and the tools that the adapter's shell lines call: bash, coreutils, util-linux (for `setsid`) and procps (for `ps`). Harness versions are pinned in the recipe, and a new pin means a new tag. The recipe has no `USER` and no `ENV` line, which avoids the two instructions that E2B's converter treats specially (a user switch and variables that apply only at build time). Whether the harnesses run as the right user with the right `PATH` is B-39. [pass 1]

### D2 — No sign-in is baked in

The image holds no login, token, key, git credential, SSH key or API environment variable. The recipe takes no secret as a build argument, and the build runs where no model or provider secret is in the environment. Tokens enter a session at run time through the proxy placeholders of P3.3, and the operator's registry password is used only for the pull. On InstaBox a snapshot saved from a machine includes any saved sign-ins, so the base snapshot is never made by logging in to a machine and saving it; it is imported from a clean registry image. [pass 1]

### D3 — Selection: the spec's image, else the tag's image

A new instance uses the `image` of its sandbox record or agent spec when one is set. Otherwise it uses `agentbase-<tag>`, where the tag is the service's image-tag setting, which is required at startup. On E2B the name also carries the size, as `agentbase-<tag>-<cpu>x<memory_gib>`, because E2B sets CPU and memory when a template is built. A tag uses lowercase letters, digits and dashes only, which every provider's name rule accepts as far as the research found (B-35). A custom `image` is assumed to be built on top of the base image; apply cannot check this ([P1.1](../phase-1/PHASE1_P1.1_AGENT_SPEC.md) D7). [pass 1]

### D4 — Build once, publish on each provider

The operator builds the recipe for linux/amd64, because InstaBox imports and Daytona snapshots accept only that architecture. The operator pushes the result to a registry; Q31 decides which one. The publish step then differs by provider. [pass 1]

| Provider | Publish | What the docs require | Open |
|----------|---------|-----------------------|------|
| InstaBox | Import the pushed image as a snapshot named `agentbase-<tag>` with the `snapshot import` command, passing `--name` and `--no-entrypoint`. The flag leaves out the unit that would run the image's default command | amd64 only; a private registry needs a username and a password from an environment variable or standard input; the import runs a throwaway builder machine for up to 30 minutes by default; the snapshot count limit applies (free plan: 5) | B-33 which credential imports, B-34 snapshot size, B-40 builder counts against the sandbox limit |
| E2B | Build a template from the recipe with E2B's template builder, once per size, named `agentbase-<tag>-<cpu>x<memory_gib>`, with CPU and memory set at build | The Dockerfile converter handles one stage only; `ENV` lines apply at build time only; `EXPOSE` and `VOLUME` are skipped; a base image needs an identifiable Linux distribution; the build has a time limit and plan ceilings on CPU and memory | B-37 the recipe on E2B, B-39 user and path |
| Daytona | Create a snapshot named `agentbase-<tag>` from the pushed image reference or from the recipe, setting CPU and memory at snapshot creation | An image reference needs a tag or digest, and `latest` is refused; a private registry is added in Daytona first; local images must be amd64; sandbox class is container | B-36 inactive snapshots, B-38 package naming, Q32 sizes |

### D5 — Release order: publish everywhere, check, then bump the tag

The operator changes the image-tag setting only after the image exists on every provider the service uses and the release check ([D8](#d8--a-release-check-starts-one-sandbox-per-provider)) has passed. A tag names one image forever; a published tag is never rebuilt or reused, so a name never changes meaning under a running service. Rollback is setting the previous tag, which works while that tag's images still exist ([D7](#d7--cleanup-keeps-the-current-and-previous-tag)). If the image is missing at the first use of a tag, the create fails with an error that names the image and provider; whether the service instead checks at startup is Q35. [pass 1]

### D6 — Existing sandboxes keep the image they started with

The sandbox row records the tag, or the custom image name, when the provider instance is created. Pause, resume, stop and start never change the image. A new tag affects only instances created after the bump: every new ephemeral session, and a named sandbox only if it has no instance yet. A named sandbox moves to a new image only by delete and apply again, which loses its files; a change in place when idle is Q27 in [P5.1](../phase-5/PHASE5_P5.1_SHARED_SANDBOXES.md). [pass 1]

### D7 — Cleanup keeps the current and previous tag

The operator keeps the current tag and the previous tag on every provider, and removes an older tag only when no sandbox row in a state other than destroyed records it. On InstaBox this means deleting a snapshot with the key scope for image deletion; the docs say machines already made from a snapshot are not affected, and the free plan keeps five snapshots, so room is kept for the next import. On E2B it means deleting a template by name, using the template list's spawn count and last-spawned time to find unused ones. Daytona makes unused snapshots inactive after two weeks by itself, which helps cleanup and also puts a rarely used current tag at risk (B-36); the operator may delete inactive ones. The service never deletes images; cleanup is a manual operator step in v1 (Q34). [pass 1]

### D8 — A release check starts one sandbox per provider

After publishing, the operator creates one sandbox per provider from the new image through the adapter. The check runs each harness's version command, confirms that the adapter's shell lines work (`setsid`, `ps`, `tail`, base64), confirms that neither harness reports a saved sign-in, and destroys the sandbox. It sends no model request and uses no model key. It costs a few minutes of provider time. Where the check is run, by hand or in CI, is Q33. [pass 1]

## Invariants

- **L1 —** No image, build argument or build log holds a credential. [pass 1]
- **L2 —** A published tag is never reused for a different image. [pass 1]
- **L3 —** The service never changes the image of an existing provider instance. [pass 1]

## Unresolved questions and blockers

| Id | Assumption or unknown | Source or evidence gap | Affected decision / blocked work | Resolution needed |
|----|-----------------------|------------------------|----------------------------------|-------------------|
| Q31 | The pushed image lives in a private registry (proposed), or a public one | Claude Code and Codex are vendor software; whether a public image may redistribute them is unchecked (inference). A private registry needs a pull credential on InstaBox and a registered registry on Daytona | D4 | Owner gate: A private; B public; also which registry |
| Q32 | Daytona gets one snapshot at one size (proposed, since the adapter does not send a size today), or one snapshot per size like E2B | Daytona sets CPU and memory at snapshot creation, so a size needs its own snapshot | D4, [P1.1](../phase-1/PHASE1_P1.1_AGENT_SPEC.md) D7 | Owner gate: A one size; B a variant per size |
| Q33 | The operator builds and publishes by hand following one written procedure (proposed), or a CI job does it | A CI job needs provider keys and registry rights in CI | D4, D8 | Owner gate: A by hand; B CI |
| Q34 | Cleanup is a manual operator step in v1 (proposed), or an automatic job removes unused old tags | Deleting a provider image is not reversible; effect on live sandboxes is unverified for E2B and Daytona (B-36) | D7 | Owner gate: A manual; B automatic after a retention period |
| Q35 | A missing image fails at the first use with a clear error (proposed), or the service checks all images at startup | A startup check needs list rights on every provider and delays boot | D5 | Owner gate: A at first use; B at startup |
| B-26 | The InstaBox build flow is answered here: import a pushed amd64 image as a snapshot. The size-lock part stays open as B-34 | [InstaBox custom images](indexing/INSTABOX_CUSTOM_IMAGES.md) | D4 | Close the flow part; keep B-34 |
| B-33 | Which InstaBox credential `snapshot import` needs | The public OpenAPI lists scopes for snapshot reads, saving a snapshot from a machine and deleting one, but no import route; the owner says the importer needs the image-write scope | D4 | The InstaBox key-scope docs, or one import with a scoped key |
| B-34 | Whether an imported snapshot has a fixed size, and whether a machine from it may use another plan size | The custom-images page does not say; the OpenAPI says a free sandbox's size is fixed | D4, [P5.1](../phase-5/PHASE5_P5.1_SHARED_SANDBOXES.md) B-32 | One import and one create |
| B-35 | Which characters and lengths InstaBox and Daytona accept in snapshot names | E2B's rule is read (lowercase letters, digits, dashes, underscores, 1–128); the other two were not found | D3 | Provider docs, or one create each |
| B-36 | What happens to existing sandboxes when an E2B template is deleted or a Daytona snapshot is deleted or goes inactive, and whether an inactive snapshot blocks a create | Daytona says inactive snapshots are unavailable for new sandboxes; nothing on existing ones. E2B's docs do not say. InstaBox says existing machines are unaffected | D6, D7 | Provider docs or a test |
| B-37 | Whether the recipe builds on E2B's Dockerfile converter, and that a Node slim base meets E2B's requirements | Docs read only; nothing built. The recipe has one stage and no `USER`, `ENV`, `EXPOSE` or `VOLUME` | D4 | One template build |
| B-38 | Which Daytona SDK and CLI the build flow uses | The docs now show `@daytona/sdk`, a `v0` namespace and `daytona-v0`; the repository imports `@daytonaio/sdk` | D4 | Daytona's current package notes |
| B-39 | Which user runs the harness on each provider and whether the global harness commands are on its path | InstaBox's machine user is UID 1000 (`node` in this base); E2B's default user is `user`; Daytona's was not read | D1 | One check per provider |
| B-40 | Whether the throwaway builder counts against the sandbox limit while an import runs, and so fails on the free plan when one sandbox exists | The docs say the builder counts while it runs; the free plan allows one sandbox | D4 | One import on the plan in use |

## Relevant cross-cutting concerns

**Secrets.** The image is the one artifact copied to every machine, so a credential in it would reach every sandbox. L1 and D2 exist for that. **Supply chain.** The recipe pins harness versions; the operator reviews a version change as a tag change. **Cost.** Imports and builds use provider time; snapshots count toward plan limits ([cleanup note](indexing/IMAGE_REPLACEMENT_AND_CLEANUP.md)). [pass 1]

## Changelog

| Pass | Date | Status | Ids | Change | Rejected | Picked by |
|------|------|--------|-----|--------|----------|-----------|
| 1 | 2026-12-02 | draft | G1–G4, D1–D8, L1–L3, Q31–Q35, B-33–B-40; answers the flow part of B-26 | New phase for the predefined base image: contents, no sign-ins, selection by tag, per-provider publish flow, upgrades, cleanup; extends P3.1 D1, P1.1 D7, P1.2 D6, P3.3 without editing them | D2: baking a logged-in snapshot, which saves sign-ins on InstaBox. D4: installing tools at sandbox start, slow and failure-prone. D5: reusing a tag, which changes what running services mean. D6: moving existing sandboxes to a new image automatically, which loses files. D7: automatic deletion in v1 | owner, asked for a predefined image with everything installed, selected by `image` else `agentbase-<AGENTBASE_IMAGE_TAG>`, and no sign-ins (NAV-11); the InstaBox import flow and its flags as stated by the owner; D5 tag immutability, D7 retention and D8 check proposed by designer, not reviewed |
