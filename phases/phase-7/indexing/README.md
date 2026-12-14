# Phase 7 research index

Status: **draft** (2026-12-02). Research only; nothing here is a design decision.

**Objective:** know how Rift's Cloudflare Tunnel and ECS deployment are set up today, what Cloudflare, AWS and Neon document for the pieces an agentbase deployment would reuse, and which parts of the agentbase code the deployment depends on, so [P7.1](../PHASE7_P7.1_ECS_DEPLOYMENT_BEHIND_RIFT_TUNNEL.md) rests on documented behavior.

**Exit criteria:** an agent can name Rift's cluster, region, tunnel placement, hostnames, secrets and logs as documented, with their source and date; can state what Cloudflare and ECS do for routing, replicas, timeouts, secrets, shutdown and deploys, each with a source; and can list what could not be confirmed.

**Locked defaults** (2026-12-02, owner, t506u): deploy agentbase on ECS and reach it through the same Cloudflare Tunnel that Rift uses.

**Open research:** P7.1 B-41–B-51.

**Entrypoints and reading order:** Rift as documented, then the Cloudflare tunnel, then ECS, then Neon, then the code fit.

**Research order:** Rift's code space `rift-code` on `main` (commit 76e3c2b7153c, read-only: `infra/aws/README.md`, `specs/003-api-ingress.md`, `infra/aws/ecs/api-tunnel-task-definition.json`, `phases/phase-9/`), then the vendors' official documentation on the live web read 2026-12-02, then the agentbase repository on GitHub main (HEAD 4fedbf1, read-only). No AWS or Cloudflare call was made, no token or secret value was read, and no paid API was used.

| Note | Question | Status |
|------|----------|--------|
| [`RIFT_TUNNEL_AND_ECS_AS_DOCUMENTED.md`](RIFT_TUNNEL_AND_ECS_AS_DOCUMENTED.md) | How is Rift's tunnel and ECS deployment set up according to Rift's own documents, and what could not be confirmed? | **draft** (2026-12-02) |
| [`CLOUDFLARE_TUNNEL_ROUTES_AND_REPLICAS.md`](CLOUDFLARE_TUNNEL_ROUTES_AND_REPLICAS.md) | Can a second hostname share an existing tunnel, and how do replicas, DNS and timeouts behave? | **draft** (2026-12-02) |
| [`ECS_FARGATE_SERVICE_BEHAVIOR.md`](ECS_FARGATE_SERVICE_BEHAVIOR.md) | How do Fargate stop, secret injection, deploys, logs, discovery and registries behave for these two services? | **draft** (2026-12-02) |
| [`NEON_POSTGRES_FOR_THE_SERVICE.md`](NEON_POSTGRES_FOR_THE_SERVICE.md) | Which Neon connection type fits the API and worker, and what do idle polls cost? | **draft** (2026-12-02) |
| [`AGENTBASE_DEPLOYMENT_FIT.md`](AGENTBASE_DEPLOYMENT_FIT.md) | What does the agentbase code assume that a deployment behind a tunnel must satisfy? | **draft** (2026-12-02) |
