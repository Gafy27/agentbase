# P1.1 Worker and sign-in

Status: draft (2026-12-19).
Depends on: [SPEC](../../SPEC.md) §3, §4. Code at `4cf110c`.

## What we build

- A `cloud/` package beside `cloud-spike/`. The spike stays for reference, and its tests move over.
- `wrangler.jsonc` holds the Worker name and bindings only. `env.staging` and `env.production` take routes and domains
  from the dashboard, not from the file.
- A settings module (zod): `WORKOS_CLIENT_ID`, `WORKOS_API_KEY`, `PUBLIC_URL`, `VAULT_KEYS`, `VAULT_KEY_ID`, `ENVIRONMENT`.
  A missing setting returns 500 and names it.
- Errors are `{ error, request_id }`. Every response carries `x-request-id`.
- WorkOS AuthKit sign-in, with GitHub enabled inside WorkOS.
  - Web: `/auth/login` and `/auth/callback`, with a session cookie.
  - CLI and desktop: `POST /auth/token` takes `{ code, code_verifier, redirect_uri }`. The CLI uses a loopback redirect on
    any port (RFC 8252). The desktop redirect is added in 3.2.
- A User Durable Object, named by the WorkOS user id. Sign-in creates its `users` row.

Check that WorkOS user ids contain no `.`. The token format in P1.2 depends on it.

## Rules

1. A sign-in that fails (bad `state`, bad verifier, WorkOS refusal) writes nothing.
2. Signing in again, on any client, reaches the same user.
3. The user id never comes from the path.
4. `cloud/` has no debug routes.

## Done when

- `wrangler deploy --env staging` serves `/health`, and a GitHub sign-in on the web creates a user.
- The same GitHub account signing in from the CLI reaches the same user.
- A tampered `state` or a wrong `code_verifier` returns 400 and writes no row.
- `grep` for account ids, `workers.dev` hosts and domains in `cloud/` finds nothing.
- A request with a missing setting returns 500 and names the setting.
