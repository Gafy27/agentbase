# P7.1 Other sandbox providers

Status: harness and E2B in place (2026-12-20). Agent37 (2026-12-22), Vercel Sandbox, Freestyle, boxd, Boat, InstaBox and Daytona are registered in `CLOUD_PROVIDERS`, each with a Worker driver unit-tested against a fake of its SDK (`test/agent37.test.ts`, `test/vercel.test.ts`, `test/sdk-providers.test.ts`); none has its live run yet. Freestyle, boxd, Boat, InstaBox and Daytona take their settings from zod schemas in `src/sandbox/<provider>/settings.ts`, which the desktop's config reads too.
Depends on: [SPEC](../../SPEC.md) §6, [P2.4](../phase-2/PHASE2_P2.4_MACHINES_ON_E2B.md), [P5.1](../phase-5/PHASE5_P5.1_PTY_RELAY_AND_REATTACH.md).

## What we build

**The live test.** `cloud/test/live/provider.test.ts`, run against staging for one named provider, through the public API with
a test token. It saves the key, creates a machine, runs `echo ok`, pauses, resumes and runs `echo ok` again. Then it opens a pty
or an SSH session and reads a prompt, deletes the machine, and asks the provider that the sandbox is gone. It destroys any
sandbox it made in a `finally`. This replaces the E2B-only test from P2.4.

**The list.** `CLOUD_PROVIDERS` in `cloud/src/drivers.ts` names the accepted providers, each with its driver, its key check and its idle-timeout
limits. `GET /sandbox-providers`, `POST /providers` and the machine routes read it. A provider joins the list in the change that passes its test.

**The providers**, in the order SPEC §13 gives. E2B is the one in the list (P2.4). Its live run under this test is still to do.

| Provider | What to check | Status |
|---|---|---|
| Agent37 | Its own fetch client. If `node:timers/promises` misbehaves, use `scheduler.wait`. | Driver in `cloud/src/agent37.ts`, settings shared with the desktop (`src/sandbox/agent37/settings.ts`), fetch-faked tests in `test/agent37.test.ts`. Registered in `CLOUD_PROVIDERS`. A turn's log and mailbox are read in chunks of `POLL_CHUNK_BYTES` (`src/sandbox/log-read.ts`), so a longer log passes Agent37's 512 KB cap. Headless: no terminal, so the live test skips that step. **Live run to do:** `npm run test:live -- agent37` against staging with an Agent37 key. |
| Vercel Sandbox | The SDK bundles. Exec streaming works over `fetch`, or use the REST exec endpoint. The key has three fields. | Driver in `cloud/src/vercel.ts`, settings shared with the desktop (`src/sandbox/vercel/settings.ts`), fake-SDK tests in `test/vercel.test.ts`. Registered in `CLOUD_PROVIDERS`. The key is the team, project and token as one JSON string in `key`, since `POST /providers` takes one value (`src/sandbox/vercel/key.ts`). Fixed size: the Worker has no per-machine size yet, so a machine gets Vercel's default. A stop drops processes, so a resume runs the service revive (`resumeSandbox`, `dropsProcesses`). **Live run to do:** `npm run test:live -- vercel` against staging. |
| Freestyle | The SDK bundles. `FreestyleApiError` keeps its class across the bundle, since errors are read by status. | Driver in `cloud/src/freestyle.ts`, settings in `src/sandbox/freestyle/settings.ts`, fake-SDK tests in `test/sdk-providers.test.ts`. Registered in `CLOUD_PROVIDERS`. Fixed size. A VM's pause keeps its memory, so its processes survive a stop. Headless. **Live run to do:** `npm run test:live -- freestyle` against staging. |
| boxd | The SDK's fetch transport, `@boxd-sh/sdk/web`, which the Worker imports in place of the gRPC transport. No REST client is written. | Driver in `cloud/src/boxd.ts`, settings in `src/sandbox/boxd/settings.ts`, fake-SDK tests in `test/sdk-providers.test.ts`. Registered in `CLOUD_PROVIDERS`. Fixed size. Lists only machines with the machine tag. Headless. **Live run to do:** `npm run test:live -- boxd` against staging. |
| Boat | The SDK's configuration takes a `fetch` and bundles. The Worker never opens SSH. | Driver in `cloud/src/boat.ts`, settings in `src/sandbox/boat/settings.ts`, fake-SDK tests in `test/sdk-providers.test.ts`. Registered in `CLOUD_PROVIDERS`. Fixed size. A stop archives the sandbox, so a resume runs the service loops again (`dropsProcesses`). Headless. **Live run to do:** `npm run test:live -- boat` against staging. |
| InstaBox | The SDK bundles. `commands.run` streams over `fetch`. Output over 1 MiB comes back whole. Attach uses SSH credentials with a TTL. | Driver in `cloud/src/instabox.ts`, settings in `src/sandbox/instabox/settings.ts`, fake-SDK tests in `test/sdk-providers.test.ts`. Registered in `CLOUD_PROVIDERS`. Fixed size, the provider's own. Headless: no ssh is offered, so a session runs by turns. **Live run to do:** `npm run test:live -- instabox` against staging. |
| Daytona | No `node:fs` or `node:os` in the Worker. The snapshot is built from the recipe's steps with the SDK's declarative builder, on the Dockerfile's `FROM` base. | Driver in `cloud/src/daytona.ts`, fake-SDK tests in `test/sdk-providers.test.ts`. Registered in `CLOUD_PROVIDERS`. Fixed size. A stop keeps the files and drops the processes, so a resume runs the service loops again (`dropsProcesses`). Headless. **Live run to do:** `npm run test:live -- daytona` against staging. |

## Rules

1. The driver contract (`src/sandbox/adapter.ts`) does not change for one provider.
2. A change made for Workers keeps the local tests passing.
3. A provider that cannot pass stays out of `CLOUD_PROVIDERS`, and its row in the table says why.

## Done when

- `npm run test:live -- <provider>` passes against staging and leaves nothing at the provider.
- The provider is in `CLOUD_PROVIDERS`.
