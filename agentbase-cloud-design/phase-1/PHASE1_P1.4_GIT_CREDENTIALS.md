# P1.4 Git credentials: one mint function, short-lived tokens, a helper that reads them

Status: draft
Depends on: [P1.2](PHASE1_P1.2_MACHINE_LIFECYCLE.md), [P1.3](PHASE1_P1.3_DATA_MODEL_AND_WORKER_API.md), [ADR_FIXED_DECISIONS.md](../ADR_FIXED_DECISIONS.md) F6, [GIT_TOKEN_TTLS.md](indexing/GIT_TOKEN_TTLS.md)

## Design explained

The cloud tier connects forges through our own apps (F6): a GitHub App, a GitLab OAuth application and a Bitbucket OAuth consumer. A machine never holds a long-lived forge credential. It holds a short-lived token minted for it, in its bootstrap environment, plus a git credential helper that hands that token to git and asks for a fresh one when it nears expiry. Git therefore never writes the token into `.git/config` or a remote URL.

Example: Ana connected GitHub (the App, installed on two repositories) and GitLab (OAuth).
1. When her machine is configured, the provisioner calls **mint** once per live connection. GitHub returns an installation token that lives one hour; GitLab returns an access token that lives two hours. Each comes back with its git username and its expiry.
2. The machine gets those tokens in its sealed bootstrap environment, and the helper is registered for each forge host.
3. Ninety minutes into a run, `git push` to GitHub asks the helper. The helper sees the GitHub token is inside the refresh margin, calls the edge with the machine's own short-lived token, gets a freshly minted one, and answers git.

Why: every credential that reaches a machine expires within hours, and the forge-side grant (installation, refresh token) never leaves the control plane. The cost is one edge call per refresh, and a hard dependency on the edge for runs that outlive a token (see [FAILURE_MODES.md](FAILURE_MODES.md)). [pass 1]

## Context and scope

The OSS code uses pasted personal tokens sealed in `connections`, and a helper that reads per-forge cache files (`src/connectors/git/sandbox.ts`). A GitHub App minting module exists but is unwired (`src/connectors/github/app.ts`). The username conventions already match the forges (`x-access-token`, `oauth2`, `x-token-auth`). This unit defines the cloud path. The OSS path is unchanged.

## Goals and non-goals

Goals:
- one mint contract for all three forges;
- verified lifetimes with a configurable margin;
- the token kept out of `.git/config`;
- an advisory branch-prefix rule.

Non-goals:
- GitHub Enterprise Server and Bitbucket Data Center in the cloud tier (Q16);
- Composio's git toolkits (F6);
- enforcing branch names.

## Decisions and rationale

### D1 — mint(connection) → username, token, expires_at [pass 1]

One function, keyed by the connection's forge in the git provider registry:

| Forge | Grant held by the control plane | Mint | Username | Lifetime source |
|-------|---------------------------------|------|----------|-----------------|
| GitHub | The App's private key (edge secret); `credential_ref` is the installation id | An installation access token for the installation's selected repositories | `x-access-token` | `expires_at` in the response; documented as 1 hour |
| GitLab | A refresh token in Supabase Vault (Q6); `credential_ref` is its secret id | Refresh: the response holds a new access token and a **new refresh token**, and the old pair is invalidated | `oauth2` | `expires_in` in the response; documented as 7200 s |
| Bitbucket | A refresh token in Supabase Vault (Q6) | Refresh for an access token | `x-token-auth` (literal, required) | `expires_in` in the response; documented as 2 hours |

The expiry always comes from the forge's response. The documented lifetimes are config fallbacks (`git.<forge>.ttlSeconds`), used only when a response omits it.

Mints of one connection are serialized by a row lock on its `git_connections` row. The new GitLab refresh token is written to Vault in the same transaction, so two concurrent mints cannot invalidate each other.

### D2 — Delivery: sealed bootstrap environment plus a helper that reads it [pass 1, pending Q15]

The bootstrap environment carries `GIT_TOKEN` and its expiry for the machine's connection. The helper:
- is registered per forge host in the machine's system git config, as the OSS code does today;
- answers `get` from the environment while the token is outside the margin;
- answers `store` and `erase` with nothing, so git never persists the token.

A refreshed token is kept in an owner-only file in the machine's runtime directory, never in a repository. With several forges on one machine, a single `GIT_TOKEN` is ambiguous; the per-forge naming is Q15.

### D3 — Refresh from the machine: a machine-scoped token [pass 1, pending Q5]

The bootstrap also carries a machine token signed by the control plane. Its claims are the machine id, the user id and an expiry (config `machineToken.ttlSeconds`), and it is re-issued on every resume and reconfigure. No table stores it: it is verified by signature, so it needs no token column.

The helper calls `POST /v1/machine/git-token` with it and names a forge. The edge checks that the machine is `ready` or `configuring`, that the connection is live, then mints inline (Q5) and returns username, token and expiry.

### D4 — Refresh margin is config, set from verified lifetimes [pass 1]

`git.<forge>.refreshMarginSeconds` decides when the helper stops trusting a token. The recommended default is 600 s for all three forges: about 17% of GitHub's one hour and 8% of GitLab's and Bitbucket's two hours, which is enough for a slow push to start safely. A push already in flight finishes on the token it started with.

### D5 — Branch-prefix rule is advisory [pass 1]

The machine's agent instructions carry a branch prefix (config) for branches it creates. Neither the minted token nor the helper enforces it, and none of the three forges scopes a token to a branch-name prefix. Forge-side branch protection or rules are the repository owner's own configuration, which agentbase neither creates nor relies on. Documentation states the rule as advisory.

### D6 — Revocation [pass 1]

A revoke (desktop) or a GitHub installation-deleted or suspended webhook sets `revoked_at` and deletes the Vault secret. Machine-held tokens stay valid until they expire (at most the forge's lifetime). The cron then reconfigures affected machines (P1.2 D6 job 6), and the edge refuses further mints for that connection at once.

## Invariants

- **L1** No forge grant (App private key, refresh token) is ever sent to a machine. [pass 1]
- **L2** A token given to a machine expires within its forge's documented lifetime. [pass 1]
- **L3** git's `store` is a no-op; the token never appears in `.git/config` or a remote URL. [pass 1]

## Unresolved questions and blockers

The open items are Q5, Q6, Q15 and Q16 in [OPEN_QUESTIONS.md](../OPEN_QUESTIONS.md).

## Changelog
| Pass | Date | Status | Ids | Change | Rejected | Picked by |
|------|------|--------|-----|--------|----------|-----------|
| 1 | 2026-12-15 | draft | D1–D6, L1–L3 | First pass; TTLs verified against vendor docs | D2: write the token into a remote URL (persists in `.git/config`). D3: give the machine the refresh token (a long-lived grant on the machine). D4: hardcode the margin (brief forbids) | F6 owner brief |
