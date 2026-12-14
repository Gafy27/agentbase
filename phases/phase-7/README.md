# Phase 7 — Deployment on ECS behind Rift's Cloudflare Tunnel

Specs and tickets sit here. `indexing/` holds the research notes for this phase.

Research index: [`indexing/README.md`](indexing/README.md).

**Objective:** The agentbase API and worker run as two Fargate services in Rift's AWS account and region, on Neon Postgres, with secrets from Secrets Manager. The API is reached through a new public hostname on the existing Rift Cloudflare Tunnel, with no public load balancer, and the CLI login handoff works through that hostname. An operator can build, deploy, roll back and read logs from a written procedure.

**Status:** designing (2026-12-02). Architecture pass 1 written for P7.1. Nothing was deployed or changed, and no AWS or Cloudflare call was made. Rift's tunnel setup is read from Rift's own documents; its tunnel name, route list and live state are not confirmed (B-41, B-42). Next: owner answers Q36–Q45, someone reads the tunnel's routes, then an independent architecture review.

## Boundaries

- Which hosting and secret store are proposed (Q8, Q13) is owned by [P2.1](../phase-2/PHASE2_P2.1_TURN_WORKER.md) and [P3.3](../phase-3/PHASE3_P3.3_CREDENTIALS.md); this phase extends them without editing them.
- The sandbox image that providers start from, and its build and cleanup, live in [Phase 6](../phase-6/README.md). The sandbox delete and idle rules this phase relies on are in [Phase 5](../phase-5/README.md).
- Rift's own services, tunnel and routes are Rift's; this phase only describes how agentbase uses them.
- No code or infrastructure file is written in this phase.

| File | Role |
|------|------|
| `PHASE7_P7.1_ECS_DEPLOYMENT_BEHIND_RIFT_TUNNEL.md` | **draft** (2026-12-02) P7.1 ECS deployment behind Rift's tunnel — G1–G4, D1–D11, L1–L4; Q36–Q45 and B-41–B-51 open; extends P2.1 Q8, P3.3 Q13, P1.3 B-4, P1.4 D5 and B-27 |
