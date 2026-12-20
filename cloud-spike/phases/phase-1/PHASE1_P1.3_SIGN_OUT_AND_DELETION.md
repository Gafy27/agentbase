# P1.3 Sign-out and account deletion

Status: draft (2026-12-19).
Depends on: [SPEC](../../SPEC.md) §4, §11, [P1.2](PHASE1_P1.2_TOKENS_AND_SCOPES.md). Sandbox cleanup depends on [P2.4](../phase-2/PHASE2_P2.4_MACHINES_ON_E2B.md).

## What we build

| Method | Path | Auth | Does |
|---|---|---|---|
| POST | `/auth/logout` | session token | Revokes that session's family and ends the WorkOS session. |
| DELETE | `/account` | `admin` | Body `{ confirm: <email> }`. Deletes the account. Returns `{ deleted: true, sandboxes_left: [...] }`. |

Deletion, in order:

1. Mark the user `deleting`. Every later request returns 401.
2. Destroy each machine's sandbox. Collect the ones that fail.
3. Delete the provider keys, sealed rows and all storage in the User object.

Sandboxes that fail to destroy are listed in the response, so the user can remove them by hand. The account is still deleted.

## Rules

1. Logout revokes only the caller's family. Other devices and API tokens keep working.
2. A session ended in the WorkOS dashboard stops working at the next refresh, within an hour.
3. Signing in after deletion creates an empty account with the same id.

## Done when

- After logout on the CLI, that CLI's token returns 401, and the desktop's session still works.
- Deleting an account with one E2B machine leaves no sandbox at E2B and no rows in the Worker's storage.
