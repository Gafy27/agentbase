# Phase 10 — Model proxy

Specs and tickets sit here. `indexing/` holds the research notes for this phase.

Research index: [`indexing/README.md`](indexing/README.md).

**Objective:** A sandbox holds only a placeholder and the address of a model proxy. The proxy, on the control plane, checks the placeholder, opens the credential that pays (the sender's subscription, else the org's API key), and forwards the request to Anthropic or OpenAI with the stream passed through unchanged. It works for Claude Code and Codex, with API keys and, behind a gate, with personal subscription logins. Stopping a session or removing a member ends model access on the next request. This unblocks personal logins in shared sandboxes and removes the command-line token stand-in.

**Status:** designing (2026-12-02). Architecture pass 1 written for P10.1. The agentbase code on `main` and OpenComputer's source were read to confirm today's state and the proxy pattern; nothing was changed or deployed. Two routes are unverified and recorded as blockers: a Claude subscription token through a non-Anthropic address (B-72) and a Codex ChatGPT login through a placeholder (B-75). Next: owner answers Q70–Q82, written answers from both providers on the terms question (B-74), a live check of B-72, then an independent architecture review.

**Build order:** by the owner's decision of 2026-12-02 (t513u, t515u), P10.1 is built first, before the P9.1 slices and before the P5.1 rules that let a shared sandbox take a personal login.

## Boundaries

- Which credential pays, and the member lifecycle, stay in [P9.1](../phase-9/PHASE9_P9.1_MEMBERSHIPS_USERS_ORGS_ACCOUNTS.md) (D3, D6) and the concurrency cap in its Q63. This phase uses them without editing them.
- The idea of a proxy and the vault stay in [P3.3](../phase-3/PHASE3_P3.3_CREDENTIALS.md) (D3, Q14, Q16). The tunnel, hostnames and timeouts stay in [P7.1](../phase-7/PHASE7_P7.1_ECS_DEPLOYMENT_BEHIND_RIFT_TUNNEL.md); this phase answers its B-50.
- Shared sandbox records stay in [P5.1](../phase-5/PHASE5_P5.1_SHARED_SANDBOXES.md).
- Billing, spend caps, other providers, caching, prompt changes, content filtering and a web interface are out of scope.
- No code or schema file is written in this phase.

| File | Role |
|------|------|
| `PHASE10_P10.1_MODEL_PROXY.md` | **draft** (2026-12-02) P10.1 Model proxy — G1–G5, D1–D13, L1–L7; Q70–Q82 and B-72–B-81 open; realizes P3.3 D3 and answers P7.1 B-50; unblocks P9.1 B-62 and the removal of the stand-in; first in the build order |
