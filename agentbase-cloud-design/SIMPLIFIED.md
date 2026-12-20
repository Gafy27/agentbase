# Cloud tier, simplified (proposal)

Not a replacement yet. It reverses some calls the owner made on 2026-12-16, so those need a yes or no first (bottom).

## The requirement, in one line

A closed beta where invited people sign in, get machines on our e2b key, run agents, and push to GitHub. Nothing more.

## What it is

One agentbase server, on one host with a persistent disk. SQLite, as today.

| Need | Simplest thing that works |
|------|---------------------------|
| Who is the user | Supabase Auth (GitHub or Google). The server checks the JWT against the JWKS. Supabase is **auth only**: no Postgres, no RLS, no data API |
| Who may sign up | An allowlist of emails in config. Anyone else gets 403. This is the cost control: we pay for every machine, and there is no billing |
| Store | The existing SQLite schema (every table already has `user_id`). Backed up with Litestream to object storage |
| Secrets | The existing `local_v1` sealing (AES-GCM, key from the host's environment) with `user_id`, table and provider as authenticated data. The key is not in the database, so a dump decrypts nothing. KMS slots in later behind the same `seal`/`open` interface |
| Model login | API keys and long-lived setup tokens only. No login files |
| Machines | e2b, operator's key, `limits.machinesPerUser` |
| Git | GitHub App only |
| Tools | Composio, owner only. Not offered to anyone else until the `/mcp/:machine` pass-through exists |
| Edge | Whatever fronts the host (a Cloudflare proxy or Tunnel is fine). No Workers code |

## Build order

1. **Multi-user server**: JWT verification, `users.email`, allowlist, per-user idle and resume loops, operator keys, machine limit.
2. **Desktop cloud mode**: sign-in, deep link, keychain refresh token, base-URL swap.
3. **GitHub App**: wire the existing `connectors/github/app.ts`, webhook, server-side token refresh.
4. **Deploy** on one host, with Litestream and a restore drill.

**Done when** the owner signs in, connects GitHub, adds an API key, creates a machine, and an hour-long turn pushes at the end.

## Each cut comes back when its trigger fires

| Cut | Comes back when |
|-----|-----------------|
| Postgres, async `Db`, dual dialect, Hyperdrive | A second server instance is needed, or one SQLite writer is measured to be the limit |
| KMS | There is a second operator, a compliance ask, or a need to revoke the key without redeploying |
| Two Workers, Durable Object, service binding, minute cron, Cloudflare Container | Never for this reason. The server is a long-lived process: run it where one can live |
| Login files (Claude, Codex, Grok) | The vendors' terms are checked and allow it |
| GitLab and Bitbucket OAuth, refresh locking | Someone invited asks for them |
| Composio for other users | The pass-through route is built |
| Billing, plans, quotas on running time | The allowlist stops being enough |

## Owner calls this reverses

1. **Cloudflare Container hosting and the two-Worker split** (decision 5).
2. **KMS from day one** (decision 4).
3. **Model login stored sealed** (decision 3): narrowed to keys and setup tokens.
4. **Postgres** (an implied part of F1): deferred.

Kept: e2b, Supabase Auth, GitHub App, Composio pass-through before user two.
