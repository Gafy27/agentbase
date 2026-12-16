# Phase 1 failure modes

A phase-wide note for P1.1–P1.5. Each row says what the person sees, what the system does, and which clause owns the behavior. Provisioner internals are deferred; where a behavior depends on the future provisioner, the row says so. Every threshold named is config.

## Provider down

| Moment | What happens | Owner |
|--------|--------------|-------|
| Create, resume, pause or delete in flight | The provisioner's provider call fails as retryable. The job is released with its attempt count kept and retried after the configured backoff. At the attempt limit the machine goes to `failed` with the provider's message as an event. The desktop shows "waiting for provider" from the events. | P1.2 D4, D5 |
| A delete that keeps failing | The machine ends in `failed`, not `deleted`, so the leaked provider resource stays visible. The person can delete again. Provider-side orphan discovery is deferred with provisioning. | P1.2 D2, D6 job 1 |
| Machines already ready | agentbase does not health-check running machines in this phase, so status stays `ready` while the machine may be unreachable. A health signal is part of the deferred provisioner work. | Q10 |
| The edge and the database | Unaffected: they never call a provider. Creates are still accepted and wait in `requested`. | P1.2 L1 |

## Composio down

| Moment | What happens | Owner |
|--------|--------------|-------|
| Configuring a new machine | Session creation fails as retryable. The machine stays in or returns to `configuring`, then `failed` at the limit. It never becomes ready without its MCP entry. | P1.5 D1, P1.2 L3 |
| Resume with a passed horizon | Same as above: the brief's rule makes a new session a precondition of `ready`, so the machine waits rather than starting without tools. A machine whose user has no grants needs no session and is unaffected. | P1.5 D4 |
| A running machine | Tool calls inside the agent fail with Composio's error, while the machine and git keep working. A cron rewrite due during the outage fails and is retried on the next run. | P1.2 D6 job 4 |
| The connect-link route | Returns an error naming the Composio API origin; nothing is stored. | P1.3 |

## A machine paused for a week

| Item | State after a week | Resume behavior |
|------|--------------------|-----------------|
| Composio session | Still valid at Composio (sessions do not expire), but past our horizon | A new session; the entry is rewritten before `ready` (P1.5 D4) |
| Git tokens | Expired (1 h GitHub, 2 h GitLab and Bitbucket) | Re-minted during `configuring` (P1.4 D1) |
| Machine token | Expired if its TTL is shorter than the pause | A new one in the fresh sealed bootstrap (P1.4 D3) |
| Model credential | May have been rotated on the computer since | Re-sent from the keychain with the resume request (P1.1 D3, Q4) |
| Provider machine | May be archived or removed under the provider's retention rules (provider-specific, deferred) | If the provider reports it gone, the resume fails as non-retryable, and the machine is `failed` with a "create a new machine" message |
| Cron | Has written a `reconcile.long_paused` event once the configured age passed | Auto-deletion is Q9 |

## A token expiring mid-run

| Token | What happens | Owner |
|-------|--------------|-------|
| Git (GitHub 1 h, GitLab and Bitbucket 2 h) | The helper refreshes inside the configured margin through the edge. A push already started finishes on its token. If the edge is unreachable when the token expires, git fails with the helper's message naming the edge; the next attempt after recovery succeeds. | P1.4 D3, D4 |
| Machine token | A run longer than its TTL can no longer refresh git. The helper's error says to resume or reconfigure the machine. Set `machineToken.ttlSeconds` above the longest expected run. | P1.4 D3 |
| Composio credential | Does not expire (it is the creating key). A horizon rewrite mid-run replaces the file, and an agent still holding the old entry keeps working, because the old session remains valid. | P1.5 D4, B-1 |
| Model credential | The agent CLI refreshes its own login on the machine, as in self-hosted mode. The cloud holds no copy to refresh. | P1.1 D3 |
| Desktop's Supabase session | The shell refreshes the JWT before it expires. If the refresh token is revoked, the app asks the person to sign in again; machines keep running. | P1.1 D2 |

## Other

- **Edge or database down.** The desktop shows the cloud as unreachable. Machines keep running, but git refreshes fail as above.
- **Missed cron runs.** Every cron job is idempotent and works from timestamps, so the next run catches up.
