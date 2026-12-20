# P2.1 Route table and host adapters

Status: draft (2026-12-19).
Depends on: [SPEC](../../SPEC.md) §3, [P1.2](../phase-1/PHASE1_P1.2_TOKENS_AND_SCOPES.md).

## What is wrong today

`src/api/server.ts` imports `node:http`, `ws` and `node:stream/consumers`. The handlers reach `node:sqlite` directly, and
`src/session/idle.ts` and `src/agent/turns.ts` use timers. None of it loads on a Worker.

## What we build

- `src/api/routes.ts`: the route table and `handle(request: Request, ctx)`, on web `Request` and `Response`. `server.ts`
  becomes the Node wrapper. `cloud/src/user.ts` is the Worker wrapper.
- Two host interfaces in `src/ports.ts`, beside the existing `Adapters`:
  - `Store`: the existing `Db` (`query`, `run`, `exec`, `transaction`), synchronous. Node uses `node:sqlite`. Workers use DO SQLite.
  - `Jobs`: `schedule(name, at)`, `cancel(name)`, one handler per name. Node uses `setTimeout`. Workers use one alarm per
    object, with the job list in a table, so a job scheduled before a restart still runs after it.
- `Blobs` and `Sockets` are added in the phases that first need them (6.3 and 5.1).
- Replace the timers in `idle.ts` and `turns.ts` with `Jobs`.

## Rules

1. Code under `src/` outside the adapters imports no host module (`node:http`, `node:sqlite`, `node:fs`, `ws`, `cloudflare:*`).
   A test greps for this.
2. The local server's tests pass unchanged.

## Done when

- `npm test` at the root passes with the routes in `routes.ts`.
- The grep test finds no host import outside the adapters.
- The `GET /agents` test passes against the local server and against the User object under workerd.
