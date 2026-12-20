# P2.5 Git connections

Status: draft (2026-12-19).
Depends on: [SPEC](../../SPEC.md) §10, [P2.2](PHASE2_P2.2_VAULT.md).

## What is wrong today

The GitHub sign-in (`src/connectors/github/sign-in.ts`) keeps its device-flow sign-ins in a process-memory `Map`. A
Durable Object loses that map when it sleeps. Nothing serves `/connections` or `/connectors` on the Worker.

## What we build

| Method | Path | Does |
|---|---|---|
| GET | `/connectors`, `/connections` | Lists them. Never the token. |
| POST | `/connections/{id}/sign-in` | Starts a device-flow sign-in. |
| GET | `/connections/sign-ins/{id}` | Reads its state. |
| DELETE | `/connections/{id}` | Removes it. |

- Pending sign-ins go in a table in the User object. They expire after 10 minutes.
- Tokens and refresh tokens are sealed with a `key_id` (P2.2).
- GitHub, GitLab and Bitbucket, as the local server has them. The GitHub App path stays unwired.
- `/tools` returns 501. Composio is not scheduled.

Writing the tokens into sandboxes happens at session start, in P4.1.

## Done when

- `agentbase connect github`, `connect list` and `disconnect github` pass their CLI tests against staging.
- A sign-in that is started, then survives the object going to sleep, then finishes, stores the connection.
