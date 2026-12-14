# Phase 9 — Memberships: users, orgs and accounts

Specs and tickets sit here. `indexing/` holds the research notes for this phase.

Research index: [`indexing/README.md`](indexing/README.md).

**Objective:** One person has one account and belongs to one or more orgs through a membership that carries a role (owner, admin or member). The org owns agents, sessions and sandboxes. The person who sends a message pays with their own Claude subscription, falling back to the org's own API key. Every API key has a creator, acts as them and expires. Removing a member cuts their access in one step, and an org always has an owner.

**Status:** designing (2026-12-02). Architecture pass 1 written for P9.1, one recommendation for each of the owner's nine items. The code on `main` was read to confirm today's state; nothing was changed or deployed. Boat and Hoplite behaviors are confirmed from their public documents where the notes say so. Next: owner answers Q52–Q64, a written answer on the terms question (B-60), then an independent architecture review.

## Boundaries

- Signup and login stay in [P1.4](../phase-1/PHASE1_P1.4_USERS_AND_AUTH.md); this phase proposes to revise its one-user-per-org rule (D2, Q19) without editing it.
- Credential storage, the model proxy and the subscription terms question stay in [P3.3](../phase-3/PHASE3_P3.3_CREDENTIALS.md) (D3, Q14). Sandbox records and sharing stay in [P5.1](../phase-5/PHASE5_P5.1_SHARED_SANDBOXES.md). Provider connections stay in [P8.1](../phase-8/PHASE8_P8.1_SANDBOX_PROVIDER_CONNECTIONS.md); this phase proposes who may manage them.
- Billing, plans, wallets, single sign-on and a web interface are out of scope.
- No code or schema file is written in this phase.

| File | Role |
|------|------|
| `PHASE9_P9.1_MEMBERSHIPS_USERS_ORGS_ACCOUNTS.md` | **draft** (2026-12-02) P9.1 Memberships — G1–G5, D1–D9, L1–L5; Q52–Q64 and B-59–B-67 open; revises P1.4 D2, D6 and Q19, P3.3 D4 and P1.2 D3 as proposals; extends P5.1, P8.1 and P4.1 |
