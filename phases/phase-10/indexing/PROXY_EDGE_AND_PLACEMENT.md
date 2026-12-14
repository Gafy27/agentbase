# The edge and the proxy's place: tunnel hostname, timeouts, streaming and deploys

**Kind:** module
**Source:** [P7.1](../../phase-7/PHASE7_P7.1_ECS_DEPLOYMENT_BEHIND_RIFT_TUNNEL.md) D5, D6, D8 and its [Cloudflare note](../../phase-7/indexing/CLOUDFLARE_TUNNEL_ROUTES_AND_REPLICAS.md); [Cloudflare connection limits](https://developers.cloudflare.com/fundamentals/reference/connection-limits/) (read 2026-12-02); [gateway compatibility guide](https://code.claude.com/docs/en/llm-gateway-protocol).
**Concerns:** the Phase 10 objective: where the proxy runs and how sandboxes reach it.
**Verdict axis:** proposal
**Status:** draft

**Question:** Where can the proxy run so provider sandboxes outside the VPC reach it, and what do the edge's limits do to model streams?

## Answer in plain language

Provider sandboxes reach the internet but not the VPC, so the proxy needs a public hostname. P7.1 already publishes the API on Rift's tunnel with a Cloud Map origin and no load balancer; a second hostname and a second origin on the same tunnel work the same way, and the proxy can be its own Fargate service. Cloudflare closes a proxied request with no response within 125 seconds and a stalled write within 30 seconds. Provider streams send bytes continuously, so the limit mostly matters for a response that is silent for that long. A firewall in front of the host can block prompts that look like markup. [S for the limits, I for the effect]

## Why it matters for this project

It answers P7.1 B-50 and shapes [P10.1](../PHASE10_P10.1_MODEL_PROXY.md) D1 and D7. Placing the proxy in its own service keeps token-opening code off the login-facing API and lets a proxy deploy leave the API alone. [I]

## How it works

The same connector in Rift's task dials `agentbase-models.rift.local` on a new port; a new hostname one label under `rift.gripe` is covered by the zone's ordinary certificate, while a deeper name needs an advanced one (P7.1 Cloudflare note). The security group admits the new port from Rift's task group only. The task has no task role and reads the database address and the vault key from Secrets Manager. A deploy starts a new task before stopping the old one, and ECS allows at most 120 seconds to stop, so a stream open at that moment is cut. [S, I]

## Key findings and evidence

| Claim | Source |
|-------|--------|
| 125-second proxy read timeout and 30-second write timeout; the shorter of tunnel and edge limits wins | Cloudflare connection limits [S] |
| A new hostname can be routed on the existing tunnel with no new connector | P7.1 D5 [S] |
| Shared-connector coupling: a Rift task restart drops agentbase streams | P7.1 D5, Q36 [S] |
| Gateways must not buffer and must forward keepalive pings | gateway compatibility guide [S] |
| A firewall can block prompts as markup | Claude Code connect guide [S] |
| ECS stop timeout is at most 120 seconds on Fargate | P7.1 D8 [S] |

## Limits and unknowns

Nothing was run through the tunnel. Not read: Cloudflare's request body limit for the zone's plan, whether a firewall rule is on, and each sandbox provider's network policy (P10.1 B-77, B-78). Not decided: the hostname (Q71). [G]

## Research recommendation

**Recommendation:** adapt P7.1: a third service from the same image on a second hostname, one task, no body inspection or caching on that host.
**Considered:** a route group inside the API (opens tokens on the login-facing process); its own tunnel (more to run).
**Why / consequences:** small blast radius; one more hand-made Cloudflare route (P7.1 B-45).
**Do not copy:** a second connector in the agentbase task for Rift's tunnel.

## Technical references

### Source documentation

See the Source line.

### File map

#### P0 — read first

| File / source | What question it helps verify |
|---------------|-------------------------------|
| P7.1 D5 and D6 | Route, hostname, timeouts |
| Cloudflare connection limits | The 125 and 30 second figures |

#### Skip

| Path / source | Why it is outside this question |
|---------------|---------------------------------|
| P7.1 database and secret decisions | Not about reaching the proxy |

### See also

[P10.1](../PHASE10_P10.1_MODEL_PROXY.md) D1, D7, D9; [P7.1](../../phase-7/PHASE7_P7.1_ECS_DEPLOYMENT_BEHIND_RIFT_TUNNEL.md) B-43, B-44, B-45, B-50.
