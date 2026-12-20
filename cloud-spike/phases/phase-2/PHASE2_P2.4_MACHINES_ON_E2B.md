# P2.4 Machines on E2B

Status: draft (2026-12-19).
Depends on: [SPEC](../../SPEC.md) §6, §7, [P2.1](PHASE2_P2.1_ROUTES_AND_ADAPTERS.md), [P2.3](PHASE2_P2.3_PROVIDER_KEYS_AND_LOGINS.md).

## What is wrong today

The spike has `createMachine` and `listMachines`, hand-written, with no zod schemas and no pause, resume or delete. Its
`/e2b/smoke` route is a debug route.

## What we build

Routes from the shared table, served by the User object, E2B only:

| Method | Path |
|---|---|
| GET | `/machines`, `/machines/{id}`, `/machines/{id}/sessions`, `/sandbox-providers`, `/agents` |
| POST | `/machines`, `/machines/{id}/pause`, `/machines/{id}/resume`, `/machines/{id}/check` |
| DELETE | `/machines/{id}` |

- `/sandbox-providers` lists `e2b`.
- `provider: "device"` returns 400. The device daemon is not scheduled.
- A live test, `cloud/test/live/e2b.test.ts`, runs against staging through the public API with a test token: save the key,
  create a machine, `echo ok`, pause, resume, `echo ok`, delete, then ask E2B that the sandbox is gone. It destroys its
  sandbox in a `finally`.
- The spike's `/e2b/smoke` is deleted once this test passes.

## Rules

1. Request and response bodies are the local ones. The CLI does not know which server it is talking to.
2. The sandbox is created on first use, not when the machine is created.
3. A cold object reads provider state again. The sync cache lives in memory.

## Done when

- `agentbase machines create|list|delete` and pause and resume pass their CLI tests against staging.
- The live E2B test passes and leaves nothing at E2B.
- `/e2b/smoke` is gone from `cloud/`.
