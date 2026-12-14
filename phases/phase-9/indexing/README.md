# Phase 9 research index

Status: **draft** (2026-12-02). Research only; nothing here is a design decision.

**Objective:** know what the agentbase code does today about users, orgs, keys and credentials, how boat and Hoplite model teams and subscriptions according to their public documents, and what Anthropic's published terms say about stored plan tokens and automated or parallel use, so [P9.1](../PHASE9_P9.1_MEMBERSHIPS_USERS_ORGS_ACCOUNTS.md) rests on checked facts.

**Exit criteria:** an agent can say, with a source, how a request becomes an org and a person today; which of the owner's stated reference behaviors a public document confirms and which stay owner-stated; and which Anthropic statements bear on stored personal tokens, shared tokens and unattended or parallel runs.

**Locked defaults** (2026-12-02, owner, t508u): each person logs in with their own Claude account and belongs to one or more orgs; the org owns agents, sessions and sandboxes; the person who starts a session pays with their own subscription.

**Open research:** P9.1 B-59–B-67.

**Entrypoints and reading order:** the code state, then boat, then Hoplite, then the terms risk.

**Research order:** the agentbase repository on GitHub `Gafy27/agentbase`, branch `main`, HEAD 4fedbf1 (2026-12-02 11:46 ART), read-only after a fetch that found no newer commit; then the vendors' public documents read on the live web 2026-12-02. No account was created, no key was used, and no paid API was called.

| Note | Question | Status |
|------|----------|--------|
| [`CURRENT_CODE_STATE.md`](CURRENT_CODE_STATE.md) | Does the code match the owner's description of orgs, users, keys and credentials? | **draft** (2026-12-02) |
| [`BOAT_MEMBERSHIP_MODEL.md`](BOAT_MEMBERSHIP_MODEL.md) | What do boat's public documents say about roles, keys, private and shared sandboxes and leaving members? | **draft** (2026-12-02) |
| [`HOPLITE_SUBSCRIPTION_MODEL.md`](HOPLITE_SUBSCRIPTION_MODEL.md) | What do Hoplite's public documents say about per-member and shared subscriptions, automations and GitHub access? | **draft** (2026-12-02) |
| [`CLAUDE_SUBSCRIPTION_TERMS_RISK.md`](CLAUDE_SUBSCRIPTION_TERMS_RISK.md) | What do Anthropic's published terms say that bears on stored plan tokens and parallel or unattended runs? | **draft** (2026-12-02) |
