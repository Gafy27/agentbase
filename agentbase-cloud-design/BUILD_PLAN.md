# Ordered build plan

Each step lands behind the previous one. "One user" means Gabriel's own account, single-tenant, while Q17 is unresolved. No step includes the provisioner (deferred).

## Week 1 — control plane for one user

1. **Supabase project.**
   - GitHub and Google providers.
   - Asymmetric JWT signing keys turned on (B-6).
   - The six tables, indexes and RLS policies (appendix Part A).
   - The `users` trigger, if Q13 is A.
   - Part B, only for the questions answered.
2. **Worker skeleton.**
   - JWT verification through JWKS.
   - Config loading: sizes, agents, toolkits, horizons, TTLs, margins, cron schedule.
   - `/v1/me` and `/v1/catalog`.
3. **Machine routes.**
   - Create, list, get, events, pause, resume and delete, writing machine rows, intents and events per P1.2.
   - Sealed bootstrap at create and resume (needs Q1–Q4 answered).
   - With no consumer yet, creates end in `requested`.
4. **Reconcile cron.** P1.2 D6 jobs 1, 2, 3 and 8, the ones that matter before a provisioner exists.
5. **Desktop cloud mode.**
   - Upgrade, browser sign-in, deep-link return, keychain items, mode switch, sign out (P1.1 D1, D2).
   - The cloud Machines tab, reading status and events.
   - The Agents tab storing the model credential in the keychain and sending it on create (P1.1 D3).
6. **GitHub App.**
   - Install flow, callback, `git_connections` row.
   - Webhook revoke.
   - The mint route for GitHub (P1.4 D1, D3, D6).
   - Reuses the existing App module's logic.
7. **Composio grants.**
   - The tools routes, the identity mapping (Q7) and connect links.
   - Session creation stays unused until configuration runs in a provisioner.

Done when: Gabriel signs in from the desktop, connects GitHub, enables a toolkit, and creates a machine. The machine is recorded in `requested` with its sealed bootstrap, and the cron turns it into a visible "waiting for provisioner" event, then `failed` at the configured age. No secret appears in any table, log or response.

## What waits

| Item | Waits for |
|------|-----------|
| The provisioner, its claim loop, provider choice and integration (Lizard default) | Gabriel reopening provisioning (F3, F4) |
| Machines actually reaching `ready`; cron jobs 4–7 doing useful work | The provisioner |
| GitLab OAuth app and Bitbucket OAuth consumer | Week 2: same mint contract, plus Vault (Q6) |
| A second user | The answer to Q17 (Composio credential scope) |
| Agent sessions and turns on cloud machines, and any terminal | Q11, a later phase |
| Idle auto-pause, long-pause deletion | Q8, Q9 |
| Self-managed forges in the cloud | Q16 |
| Billing, plans, teams | Not in scope |
| Program and tickets passes for these specs | Independent review, then Gabriel marking each architecture spec BINDING |
