# Sandbox providers: E2B, Daytona, InstaBox (and Modal for later)

**Kind:** synthesis
**Source:** E2B docs (https://e2b.dev/docs/commands/background, /sandbox/persistence, /sandbox/metadata, /sandbox/environment-variables, /template/quickstart, /billing); Daytona docs (https://www.daytona.io/docs/en/sandbox-management, /process-code-execution); InstaBox (https://instabox.sh/, https://instabox.sh/docs/integrations/sdk-quickstart, /docs/machines/run-commands, /docs/machines/auto-pause, https://api.instabox.sh/v1/openapi.json); Modal (https://modal.com/docs/guide/sandboxes). All read 2026-12-01.
**Concerns:** Phase 3 objective; the sandbox adapter interface, sizes, idle pause
**Verdict axis:** dependency-candidate
**Status:** draft

Tags: [S] stated in the cited source; [I] inference by this note.

**Question:** Does each provider offer what the minimal adapter needs: create from an image with a size, run a detached command and reattach, environment injection, read a file by offset, pause or stop and resume, destroy, list by tag?

## Answer in plain language

**E2B** covers all of it. Sandboxes start from templates; CPU and memory are fixed when a template is built. Commands can run in the background with the timeout disabled and be reattached from another process by process id. Pause keeps files and memory, resumes in about a second, and stops compute billing. Sandboxes carry metadata and can be listed by it. [S]

**Daytona** covers most of it. Sandboxes start from snapshots or images; CPU (1 to 4), memory (1 to 8 GiB) and disk (1 to 10 GiB) are set at create from an image. Container sandboxes cannot pause; stop keeps files and drops memory. Background process sessions exist; reattaching from another client was not confirmed. Labels exist. [S]

**InstaBox** is a real product: "InstaBox gives each agent a Linux machine of its own in the cloud", each a Firecracker microVM with 4 vCPUs and 8 GiB by default, a REST API at api.instabox.sh, a CLI and a TypeScript SDK published as `@insforge/instabox-sdk`. It covers the interface: create from a template version or snapshot with a plan size, metadata, environment and a delete deadline; exec with per-command environment and per-command secrets, streamed as SSE; file download with byte ranges; suspend (pause) keeping memory and processes, resume, stop, start, delete. A single exec is capped at 600 seconds; longer work uses background jobs shown in the CLI and SDK. It auto-pauses idle sandboxes (default 30 minutes, 5 to 30 on paid plans) and offers activity leases to keep a sandbox awake during a silent task. [S]

**Modal** has sandboxes with exec and streamed output, timeouts up to 24 hours, idle timeouts, tags, lookup by id and inline secrets. It is out of v1. [S]

## Why it matters for this project

All three v1 providers fit one small adapter. Differences the adapter must hide: E2B sizes are template variants; Daytona stops instead of pausing; InstaBox needs background jobs for turns over ten minutes and an activity lease so it does not pause mid-turn. [I]

## How it works

The worker asks the adapter for a sandbox of 4 vCPUs and 8 GiB from the base image, tagged with the machine id. E2B: pick the template variant of that size. Daytona: create from the base image with those resources. InstaBox: create from the base snapshot with those `vcpus` and `memMiB`. The adapter then starts the harness detached, writing to a log file, and later reads that file by offset. [I]

## Key findings and evidence

- E2B: background command, timeout 0, `commands.connect(pid)`; output only to the starting process, so redirect to a file (background page). Pause about 4 s per GiB, resume about 1 s, indefinite paused retention by default, 1-hour and 24-hour continuous caps (persistence page). Max 8 vCPU and 8 GiB on Hobby, "8+" on Pro, default 2 vCPU and 512 MiB, no compute charge while paused (billing page). CPU and memory set at template build (billing and template pages). Environment variables at create or per command, "not for secrets"; E2B Secrets inject into outbound HTTPS outside the sandbox (environment-variables page). [S]
- Daytona: default 1 vCPU, 1 GiB, 3 GiB disk; limits 4, 8, 10; auto-stop default 15 minutes; auto-archive, auto-delete, wall-clock TTL; container stop keeps filesystem, not memory; labels (sandboxes page). Background process sessions with listing (process page). [S]
- InstaBox: sizes per plan (Pro 2/4, 4/8, 8/16 vCPU/GiB; Builder up to 16/32; Team and Enterprise up to 32/64); free org limited to one sandbox; `env` for the whole sandbox re-exported after each start and resume; exec `envs` and `secretEnvs` resolved at exec time and "never stored or written into the sandbox"; exec timeout default 60, max 600; SSE streaming with `Accept: text/event-stream`; lifecycle calls return operations and require an `Idempotency-Key`; `deleteAfterSeconds` 60 to 86,400; `networkPolicy` limits outbound connections (OpenAPI document). Auto-pause default 1,800 s, paid range 300 to 1,800 in whole minutes or 0; leases of 30 to 3,600 s (auto-pause page). [S]
- The InstaBox SDK package scope `@insforge` suggests the vendor is InsForge; the site does not say so on the pages read. [I]

## Limits and unknowns

Not read: Daytona start latency, stopped-state price and cross-client reattach; E2B paused-storage price; InstaBox retention, resume latency, pricing, the plain-API form of background jobs, and the snapshot build flow. Each is a blocker in P2.1 or P3.1. Nothing was run.

## Research recommendation

**Recommendation:** adopt E2B, Daytona and InstaBox behind one adapter; build E2B first.
**Considered:** Modal now; the owner did not pick it for v1.
**Why / consequences:** E2B has every needed feature verified; InstaBox has a notable extra in per-exec secrets that never enter the sandbox, which could later replace environment injection.
**Do not copy:** InstaBox's 30-minute default idle pause as the service's grace period; the service's sweeper decides.

## Technical references

### File map

#### P0 — read first

| File / source | What question it helps verify |
|---------------|-------------------------------|
| https://e2b.dev/docs/commands/background | Reattach |
| https://api.instabox.sh/v1/openapi.json | InstaBox create, exec, suspend fields |

#### P1 — implementation detail

| File / source | When to open it |
|---------------|-----------------|
| https://www.daytona.io/docs/en/sandbox-management | Daytona sizes and lifecycle |
| https://instabox.sh/docs/machines/auto-pause | InstaBox idle and leases |
| https://modal.com/docs/guide/sandboxes | When Modal is added |
