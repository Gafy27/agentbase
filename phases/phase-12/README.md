# Phase 12 — Connector proxy

Specs and tickets sit here. `indexing/` holds the research notes for this phase.

Research index: [`indexing/README.md`](indexing/README.md).

**Objective:** The model proxy of Phase 10 becomes a general gateway. A sandbox holds a placeholder and an address per connector, never a real credential. The proxy checks the placeholder, finds the person's or org's connection, swaps in the credential (minting a short-lived, repository-scoped token for GitHub), and forwards. The first two connectors are GitHub, through an agentbase GitHub App with git and the GitHub command line routed through the proxy, and Firecrawl, through a sealed API key. Connections are personal or org-owned under the Phase 9 rules, with audit, revocation, a host limit that confines a copied placeholder, a generic connector definition, `connect`, `connect list` and `disconnect` commands, and an optional agent field that picks the connectors.

**Status:** designing (2026-12-02). Architecture pass 1 written for P12.1. The agentbase code on `main` was read to confirm what P10.1 built; GitHub, git, Firecrawl, Codex and Claude Code documents were read live. Nothing was changed, registered, deployed or run against a provider. Unverified and recorded as blockers: the GitHub command line against a proxy host (B-82), git pushes through the tunnel (B-83), which headers need rewriting (B-84), and Firecrawl's hosted MCP through a proxy (B-90). Next: owner answers Q83–Q100, the operator registers the GitHub App (B-86), then an independent architecture review.

**Build order:** P10.1 is first by the owner's decision of 2026-12-02. This phase follows it and reuses its placeholder table, caller check and stream relay.

## Boundaries

- Model credentials, the placeholder idea and the relay stay in [P10.1](../phase-10/PHASE10_P10.1_MODEL_PROXY.md); this phase extends it without editing it.
- Which credential pays, shared sandboxes and member removal stay in [P9.1](../phase-9/PHASE9_P9.1_MEMBERSHIPS_USERS_ORGS_ACCOUNTS.md); sealed keys entered hidden stay in [P8.1](../phase-8/PHASE8_P8.1_SANDBOX_PROVIDER_CONNECTIONS.md); the tunnel and hostnames stay in [P7.1](../phase-7/PHASE7_P7.1_ECS_DEPLOYMENT_BEHIND_RIFT_TUNNEL.md).
- This phase proposes replacing the GitHub token rule of [P3.3](../phase-3/PHASE3_P3.3_CREDENTIALS.md) D5 and adding one optional field to the agent file of [P1.1](../phase-1/PHASE1_P1.1_AGENT_SPEC.md); neither is edited.
- User-defined connectors, GitHub Enterprise Server, webhooks, merge policy, Firecrawl billing and a stored GitHub user token are out of scope.
- Code and schema for slices 1–5 are written (pass 2). Live GitHub and Firecrawl checks remain open (B-82–B-94).

| File | Role |
|------|------|
| `PHASE12_P12.1_CONNECTOR_PROXY.md` | **draft** (2026-12-02) P12.1 Connector proxy — G1–G6, D1–D14, L1–L8; Q83–Q100 and B-82–B-94 open; extends P10.1, P9.1, P8.1 and P7.1; proposes replacing P3.3 D5 and one agent field |
