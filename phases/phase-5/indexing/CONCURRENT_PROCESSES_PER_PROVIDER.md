# Concurrent harness processes in one sandbox, per provider

**Kind:** synthesis
**Source:** provider documentation read 2026-12-02 (links below); adapter source `src/sandbox/adapter.ts` on GitHub main, HEAD fe26280, read-only.
**Concerns:** whether several detached harness processes can share one sandbox (P5.1 B-28).
**Verdict axis:** live
**Status:** draft

**Question:** Do E2B, Daytona and InstaBox document running several background processes at once in one sandbox, each in its own working folder, and what does the adapter need from them?

## Answer in plain language

Yes on paper, for all three. Each provider documents a way to start a command that keeps running after the call returns, and each documents a working-folder option for a command. None documents a cap on concurrent background commands, and none was tested live. The adapter does not need provider process features at all. It starts each harness with a shell line that detaches it and gives it its own process group, reads its log from a byte offset, checks it with `ps`, and kills the group. All of that runs through the provider's plain command call. [S][I]

What stays unknown is behavior, not capability. The notes say nothing about memory use of several harness processes, and nothing about whether a shell-detached process outlives its command call on each provider. Those two gaps are P5.1 B-29 and B-30. B-28 is narrowed, not closed. [I]

## Why it matters for this project

[P5.1](../PHASE5_P5.1_SHARED_SANDBOXES.md) D3 and D4 assume that a second session can start a second process in the same machine without provider help. If a provider killed a command's children when its exec call returned, shared sandboxes would fail on that provider. If memory ran out with a few harnesses, Q26 (a cap) would become necessary. Both are cheap to check live and expensive to find in production. [I]

## How it works

Two sessions share one E2B machine. The worker calls the adapter's start for session A with a command and a message id. The adapter runs one shell line through the provider's command call. That line makes the log folder, starts the harness under `setsid` with output going to a file named for the message, and prints the process id. The call returns at once. The same happens for session B with a different working folder in its command. Each poll reads the log from a stored byte offset. A stop of session A kills the negative process id, which is the whole group, and leaves session B alone. This is how the code on GitHub main behaves, as a unit-tested shell layer against a local shell only. [S]

## Key findings and evidence

| Provider | What is documented | Source |
|----------|--------------------|--------|
| E2B | A command can run in the background; a background command needs the command timeout set to 0 to outlive the client; a command takes its own working-folder option; a running command can be listed and reattached by process id. The sandbox keeps running and pausing keeps memory. [S] | [Run background commands](https://docs.e2b.dev/commands/background), [Commands](https://docs.e2b.dev/commands), [Persistence](https://docs.e2b.dev/sandbox/persistence) |
| Daytona | Process execution takes a working folder and a timeout (10 seconds by default); sessions are independent shells that can run several background commands and be listed; stopping a sandbox keeps files and drops memory. [S] | [Process and code execution](https://www.daytona.io/docs/en/process-code-execution/), [Sandboxes](https://www.daytona.io/docs/en/sandboxes/) |
| InstaBox | Background jobs are started with an exec flag and managed with job list, logs, wait and kill; exec takes a working-folder option; the plain exec call caps at 600 seconds, which does not bind a detached process; suspend keeps memory and processes. [S] | [Run commands](https://instabox.sh/docs/machines/run-commands), [Snapshots and storage](https://instabox.sh/docs/machines/storage) |
| Adapter | A process is its own group leader through `setsid`, so its pid is its group id and kill reaches its children; the log is `/tmp/agentbase/<key>.log`; reading uses `tail -c` and base64. | `src/sandbox/adapter.ts:44-58`, HEAD fe26280 |

## Limits and unknowns

Documentation and source were read. No sandbox was created. Not established: how much memory two or three Claude Code or Codex processes use together; whether Daytona's or E2B's command call kills the process group on return; whether any provider limits processes per machine. Daytona stopping a machine drops all processes by design, which is acceptable only because every session is idle at that moment ([P5.1](../PHASE5_P5.1_SHARED_SANDBOXES.md) D5). A live check of B-29 and B-30 on one provider settles most of this. [G]

## Research recommendation

**Recommendation:** adopt the shell-only process layer for shared sandboxes and run one live check per provider before the first shared use: start two detached processes in different folders, end the exec call, pause and resume, then kill one and confirm the other lives.
**Considered:** per-provider process APIs (E2B `commands`, Daytona sessions, InstaBox jobs). They give better listing but triple the adapter surface and split behavior across providers.
**Why / consequences:** one code path for all three. Cost: the service owns pid and log bookkeeping.
**Do not copy:** the assumption that a process survives its exec call. Treat it as unverified until B-30 is checked.

## Technical references

### Source documentation

E2B, Daytona and InstaBox pages in the table above, read 2026-12-02. Where the Daytona docs describe a `v0` SDK namespace and the repo imports `@daytonaio/sdk`, see [P6.1](../../phase-6/PHASE6_P6.1_PREDEFINED_BASE_IMAGE.md) B-38.

### File map

#### P0 — read first

| File / source | What question it helps verify |
|---------------|-------------------------------|
| `src/sandbox/adapter.ts:44-58` | How start, read, alive and kill use shell only |
| [E2B background commands](https://docs.e2b.dev/commands/background) | Timeout 0 and reattach |

#### P1 — implementation detail

| File / source | When to open it |
|---------------|-----------------|
| [Daytona process and code execution](https://www.daytona.io/docs/en/process-code-execution/) | Sessions versus one-shot exec |
| [InstaBox run commands](https://instabox.sh/docs/machines/run-commands) | Jobs and the exec cap |

#### Skip

| Path / source | Why it is outside this question |
|---------------|---------------------------------|
| Provider code-interpreter features | The harness is a CLI process, not a notebook |

### See also

[`PROVIDER_SANDBOX_COUNT_LIMITS.md`](PROVIDER_SANDBOX_COUNT_LIMITS.md) for why one machine per session may not be possible. [P3.1 indexing](../../phase-3/indexing/SANDBOX_PROVIDERS.md) for the original provider survey.
