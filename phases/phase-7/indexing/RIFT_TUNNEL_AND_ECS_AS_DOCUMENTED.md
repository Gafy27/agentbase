# Rift's Cloudflare Tunnel and ECS deployment, as Rift documents them

**Kind:** map
**Source:** Rift code space `rift-code`, branch `main`, commit 76e3c2b7153c, read 2026-12-02: `infra/aws/README.md`, `specs/003-api-ingress.md`, `infra/aws/ecs/api-tunnel-task-definition.json`, `phases/phase-9/PHASE9_P9.1_API_INGRESS.md`, `PHASE9_P9.2_HANDOFF.md`, `PHASE9_P9.2_INGRESS_BENCHMARK.md`; agent memory note (2026-11-22) on the API address.
**Concerns:** how the existing tunnel is deployed, so agentbase can reuse it (P7.1 D1, D5; B-41, B-42, B-45).
**Verdict axis:** archaeology
**Status:** draft

**Question:** How is Rift's Cloudflare Tunnel deployed, where does `cloudflared` run, which hostnames and routes exist, and which region and cluster hold it, according to Rift's own documents?

## Answer in plain language

According to Rift's documents, `https://api.rift.gripe` is served through a named, remotely managed Cloudflare Tunnel. The connector, `cloudflared`, runs as a second container, a sidecar, in the same Fargate task as the Rift API. The task is the ECS service `rift-api-tunnel` in the cluster `rift` in `us-east-2`. The connector starts from a tunnel token kept in Secrets Manager as `rift/cloudflared-token`. At the tunnel, a public hostname rule sends `api.rift.gripe` to `http://localhost:3000`. On 2026-11-23 the DNS record for `api.rift.gripe` was changed to a proxied CNAME to the tunnel's `cfargotunnel.com` address, and the application load balancer was deleted. The documents are a record up to that date, not a live inventory, and the tunnel's name and its current route list are not written down. [S]

## Why it matters for this project

The request is to reuse "the same Cloudflare Tunnel". That means agentbase does not get its own connector by default. It gets a new route on a tunnel whose only connector lives in Rift's API task, and it must reach the agentbase API across the VPC. The unconfirmed parts (tunnel name, routes, live state) are what an operator must read before changing anything. [I]

## How it works

A request for `api.rift.gripe` reaches Cloudflare's edge, which ends TLS. Cloudflare forwards it down the tunnel to the `cloudflared` container in the Rift API task. That container sends it over localhost to the API container on port 3000. The `cloudflared` container starts only after the API container's health check passes, and both containers are essential, so if either stops, ECS replaces the whole task. The connector opens no inbound port. Outbound access to Cloudflare, Neon and AWS services uses the task's public address. [S]

## Key findings and evidence

| Claim | Source |
|-------|--------|
| Region `us-east-2`; ECS Fargate; cluster named `rift`; lakeFS and the API in Docker; Neon Postgres; Secrets Manager; Cloud Map private namespace `rift.local` with lakeFS at `lakefs.rift.local:8000` | `infra/aws/README.md` intro and sections 3–5 [S] |
| Production API address is `https://api.rift.gripe`; DNS at Cloudflare | `infra/aws/README.md` section 6; memory note 2026-11-22 [S] |
| The tunnel trial service is `rift-api-tunnel`, family `rift-api-tunnel`, 256 CPU units and 512 MiB, x86-64, awsvpc, no load balancer; containers `api` and `cloudflared` | Task definition; `PHASE9_P9.2_HANDOFF.md` [S] |
| `cloudflared` is pinned by tag and digest, runs with the no-autoupdate and run arguments, gets `TUNNEL_TOKEN` from a Secrets Manager entry, depends on `api` being HEALTHY, opens no port; logs go to `/ecs/rift-tunnel` | Task definition [S] |
| The token secret is `rift/cloudflared-token`; the tunnel was created through the Cloudflare CLI; the hostname `api.rift.gripe` to `http://localhost:3000` was added by Gabriel in the dashboard | `PHASE9_P9.1_API_INGRESS.md`; `PHASE9_P9.2_INGRESS_BENCHMARK.md`, cutover section [S] |
| Cutover on 2026-11-23: the DNS record for `api.rift.gripe` now points to the tunnel's address, proxied; the ALB, its listeners, target group and its security group were deleted; DNS rollback to the ALB is gone | `PHASE9_P9.2_INGRESS_BENCHMARK.md` [S] |
| Tasks use public subnets with public addresses for outbound traffic; the group `rift-tasks-sg` allows lakeFS port 8000 from itself and, until the ALB was removed, port 3000 from the ALB | README section 5; benchmark note [S] |
| The service `rift-api` (revision 9) kept running with no traffic, at about the cost of one small task, pending a decision | Benchmark note [S] |
| Safeguards Rift sets for tunnel use: named tunnel, not a quick tunnel; disable caching and interactive challenges on API, auth and stream routes; do not blindly trust `CF-Connecting-IP`; a 100 MB request cap on free and pro plans; a 125-second read timeout | `specs/003-api-ingress.md` section 4 [S] |
| The tunnel is a single connector, which is not fault tolerant; a connected tunnel can be healthy while the API is down | `specs/003-api-ingress.md` section 2 and 4 [S] |

## Limits and unknowns

Not confirmed, and not checked live: the tunnel's name and ID, the full route list, the Cloudflare plan, whether the `rift-api` service still runs, whether any second connector exists, and the account's current settings. The Rift documents say parts of their own README are out of date. Rift's benchmark note records that the Cloudflare CLI has no tunnel commands, that reading tunnel configuration through the API was denied, and that routes were added in the dashboard. Account and network identifiers appear in the Rift documents and are deliberately not copied here. [G]

## Research recommendation

**Recommendation:** adapt: reuse the region, cluster, network shape, secret naming pattern and log pattern, and treat the tunnel's routes and live state as things to read before the first change.
**Considered:** copy Rift's task definition wholesale, including its sidecar. It would give agentbase its own connector on the same tunnel, which misroutes Rift's localhost route (see the routes note).
**Why / consequences:** agentbase inherits Rift's proven shape and its single-connector risk. The owner decides in Q36 whether to accept that.
**Do not copy:** Rift's reuse of one execution role and one security group for several services, or the `localhost` origin, which only works inside Rift's own task.

## Technical references

### Source documentation

Rift `infra/aws/README.md`, `specs/003-api-ingress.md` and `phases/phase-9/` in the space `rift-code`, `main`, commit 76e3c2b7153c. The same files exist on the `instinct` branch at commit 66cf9ab0c1fb.

### File map

#### P0 — read first

| File / source | What question it helps verify |
|---------------|-------------------------------|
| `phases/phase-9/PHASE9_P9.2_HANDOFF.md` | What was deployed on 2026-11-23 and how |
| `phases/phase-9/PHASE9_P9.2_INGRESS_BENCHMARK.md` | Cutover, ALB removal, database correction |
| `infra/aws/ecs/api-tunnel-task-definition.json` | Sidecar shape, dependency, secret injection |

#### P1 — implementation detail

| File / source | When to open it |
|---------------|-----------------|
| `infra/aws/README.md` | Cluster, namespace, roles and the build and deploy runbook |
| `specs/003-api-ingress.md` | Safeguards and cost model |

#### Skip

| Path / source | Why it is outside this question |
|---------------|---------------------------------|
| lakeFS task definitions, S3 and IAM policy files | agentbase uses none of them |

### See also

[`CLOUDFLARE_TUNNEL_ROUTES_AND_REPLICAS.md`](CLOUDFLARE_TUNNEL_ROUTES_AND_REPLICAS.md) for how a second hostname and replicas behave.
