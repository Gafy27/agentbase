# agentbase cloud spike

A local test of the riskiest part of a Cloudflare Workers version of agentbase: the control plane's SQLite store and
vault running on Workers and Durable Objects. It is not deployable and does not call any sandbox provider.

What it runs:

- **`src/schema.generated.ts`**, generated from the real `../src/storage/schema.sql` by `scripts/sync-schema.mjs`.
- **`src/db.ts`** adapts a Durable Object's SQLite to the `query / run / exec / transaction` shape `src/storage/store.ts` uses.
- **`src/vault.ts`** is a WebCrypto port of `src/credentials/vault.ts`, with the same stored layout.
- **`src/index.ts`**: one `Store` Durable Object per user, and a few routes.

## Run it

```bash
npm install
npm test          # 13 tests under workerd
npm run dev       # wrangler dev --local on :8787, no Cloudflare account needed
```

`npm run dev` reads `.dev.vars` (copy `.dev.vars.example`). For a real deploy, `SEAL_KEY` becomes a `wrangler secret`.

## What the tests show

- The Worker opens a value the **Node** vault sealed (`test/fixture.json`), so the stored format is compatible with the
  existing control plane.
- The real schema applies inside a Durable Object, and its unique index rejects a duplicate machine name (mapped to 409).
- Users are isolated by Durable Object: one user's machines are invisible to another.
- Secrets are stored sealed, and the stored bytes don't contain the plaintext.
- Sealing and opening 200 values takes a few milliseconds of wall time, which is well inside the free plan's
  10 ms CPU limit for crypto. This is wall time, not measured CPU, so treat it as an upper bound.

## E2B provider check

`POST /e2b/smoke` (bearer token) runs one full sandbox lifecycle through the E2B SDK: create, exec, pause, resume,
exec, kill. Run it locally with `E2B_API_KEY` in `.dev.vars`. Result from a local run and from the deployed Worker, against the real E2B API: all six
steps passed, with each step taking about 170–750 ms wall time. The deployed copy has `E2B_API_KEY` as a Worker secret.

Finding: the E2B SDK imports Node built-ins (`node:fs` and others), so the Worker needs the `nodejs_compat` flag.
Without it, the Worker fails at startup with "No such module node:fs".

## Not covered

- Other sandbox providers. E2B is checked (see above); the rest are unverified.
- Turns, the log pump, idle timers and the websocket terminal relay.
- Accounts and authentication. The routes are open, so this must not be deployed as is.
- Deployment, limits under real load, and the free-plan subrequest limit.
