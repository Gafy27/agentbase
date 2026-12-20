# P7.1 Other sandbox providers

Status: draft (2026-12-19).
Depends on: [SPEC](../../SPEC.md) §6, [P2.4](../phase-2/PHASE2_P2.4_MACHINES_ON_E2B.md), [P5.1](../phase-5/PHASE5_P5.1_PTY_RELAY_AND_REATTACH.md).

## What we build

**The live test.** `cloud/test/live/provider.test.ts`, run against staging for one named provider, through the public API with
a test token. It saves the key, creates a machine, runs `echo ok`, pauses, resumes and runs `echo ok` again. Then it opens a pty
or an SSH session and reads a prompt, deletes the machine, and asks the provider that the sandbox is gone. It destroys any
sandbox it made in a `finally`. This replaces the E2B-only test from P2.4.

**The list.** `CLOUD_PROVIDERS` in `cloud/src/providers.ts` names the accepted providers. `GET /sandbox-providers` and
`POST /providers` read it. A provider joins the list in the change that passes its test.

**The providers**, in the order SPEC §13 gives:

| Provider | What to check |
|---|---|
| Agent37 | Its own fetch client. If `node:timers/promises` misbehaves, use `scheduler.wait`. |
| Vercel Sandbox | The SDK bundles. Exec streaming works over `fetch`, or use the REST exec endpoint. The key has three fields. |
| Freestyle | The SDK bundles. `FreestyleApiError` keeps its class across the bundle, since errors are mapped with `instanceof`. |
| boxd | The transport is `fetch`, not a Node agent or gRPC. Otherwise use the REST API. |
| Boat | The SDK's configuration takes a `fetch` and bundles. The Worker never opens SSH. The CLI connects with its own key. |
| InstaBox | The SDK bundles. `commands.run` streams over `fetch`. Output over 1 MiB comes back whole. Attach uses SSH credentials with a TTL. |
| Daytona | No `node:fs` or `node:os`. Build the snapshot with the SDK's declarative builder, or have the CLI build it once. |

## Rules

1. The driver contract (`src/sandbox/adapter.ts`) does not change for one provider.
2. A change made for Workers keeps the local tests passing.
3. A provider that cannot pass stays out of `CLOUD_PROVIDERS`, and its row in the table says why.

## Done when

- `npm run test:live -- <provider>` passes against staging and leaves nothing at the provider.
- The provider is in `CLOUD_PROVIDERS`.
