# P1.2 Tokens and scopes

Status: draft (2026-12-19).
Depends on: [SPEC](../../SPEC.md) §4, [P1.1](PHASE1_P1.1_WORKER_AND_SIGN_IN.md).

## What we build

Tokens are issued after sign-in. Each is `<prefix><user_id>.<secret>`, where the secret is 32 random bytes in base64url.
The Worker reads `user_id` to route the request. The User object compares the SHA-256 of the whole token.

| Kind | Prefix | Lifetime | Scopes |
|---|---|---|---|
| Session | `abs_` | 1 hour | all |
| Refresh | `abr_` | 30 days, rotated on each use | only `/auth/refresh` |
| API | `abk_` | owner's choice, at most 1 year, or none | the ones chosen |

Table `tokens`, in the User object only (the local `schema.sql` is unchanged):
`id, user_id, kind, name, hash UNIQUE, scopes, created_at, last_used_at, expires_at, revoked_at, parent_id`.

| Method | Path | Auth | Does |
|---|---|---|---|
| POST | `/auth/refresh` | refresh token | Returns a new pair. |
| GET | `/tokens` | `admin` | Lists tokens. Never the hash. |
| POST | `/tokens` | `admin` | `{ name, scopes, expires_in_days? }`. Returns the `abk_` once. |
| DELETE | `/tokens/{id}` | `admin` | Revokes it. |

Scopes are checked at the Worker before the call is forwarded:

| Scope | Routes |
|---|---|
| `machines:read` | every `GET` except `/tokens` |
| `machines:write` | `POST` and `DELETE` on `/machines...` |
| `sessions:write` | `/agent-sessions...` writes, approvals, cancel |
| `providers:write` | `/providers`, `/subscriptions` writes |
| `connections:write` | `/connections` writes |
| `admin` | `/tokens`, `/account` |

## Rules

1. Only the hash is stored. The token is shown once.
2. A wrong user, a wrong hash, an expired token and a revoked token all return the same 401.
3. Reusing a refresh token that was already rotated revokes its whole family (`parent_id` chain). This is the one rule here
   that earns its complexity: it means the token was stolen.
4. An API token cannot hold a scope its creator lacks.
5. A route with no declared scope fails a test. A token without the scope gets `403 { error: "missing scope", scope }`.
6. A record that is in another user's object returns 404. The Durable Object is the tenancy boundary.

## Done when

- A session token works for an hour, then returns 401. A refresh returns a working one.
- Replaying a rotated refresh token makes the newest session token 401 too.
- An `abk_` with another user's id but this user's secret returns 401.
- A `machines:read` token lists machines and gets 403 on `POST /machines`.
- Another user's session token on this user's machine id returns 404.
- The `tokens` table holds no plaintext token.
- Adding a route without a scope makes the route-table test fail.
