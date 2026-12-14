# Cloudflare Tunnel: more than one hostname on a tunnel, replicas, DNS and timeouts

**Kind:** module
**Source:** Cloudflare documentation, read 2026-12-02: [create a remotely managed tunnel](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/get-started/create-remote-tunnel/), [DNS routing](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/routing-to-tunnel/dns/), [tunnel availability and replicas](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/configure-tunnels/tunnel-availability/), [deploy replicas](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/configure-tunnels/tunnel-availability/deploy-replicas/), [run parameters](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/configure-tunnels/run-parameters/), [connection limits](https://developers.cloudflare.com/fundamentals/reference/connection-limits/), [HTTP headers](https://developers.cloudflare.com/fundamentals/reference/http-headers/).
**Concerns:** whether agentbase can share Rift's tunnel and how requests behave (P7.1 D5, D6; Q36; B-43–B-45).
**Verdict axis:** live
**Status:** draft

**Question:** Can a second hostname be published on an existing remotely managed tunnel, what happens if a second connector runs the same tunnel, and what do DNS, timeouts and headers do to API and event-stream traffic?

## Answer in plain language

Yes. A tunnel can carry many published application routes, each a hostname with its own service URL. The service URL can be any address the connector can reach, not only localhost. A remotely managed tunnel keeps its routes at Cloudflare, so adding one is a change in the dashboard or API, and the running connector picks it up. A second hostname needs a DNS record that is a CNAME to the tunnel's `cfargotunnel.com` address. A second connector running the same tunnel is a replica, and Cloudflare sends each request to the geographically closest replica with no steering, so every replica must be able to reach every route's origin. [S]

For long requests, Cloudflare's proxy gives up waiting for a response after 125 seconds and for a write after 30 seconds. cloudflared adds a second layer of timeouts toward the origin, and the shorter one wins. [S]

## Why it matters for this project

The owner asked for "the same tunnel". The default design adds a route and leaves the connector in Rift's API task. Running agentbase's own connector on the same token would send some of Rift's traffic to a task where Rift's `localhost:3000` origin does not exist. The timeouts decide the event-stream heartbeat. [I]

## How it works

An operator opens the tunnel in the dashboard and adds a published application route: a subdomain and domain, then a service URL such as an internal service name and port. Cloudflare answers requests for that hostname through the tunnel; the connector opens a connection to the service URL from inside the VPC. A path on the route is matched but not stripped, so the origin sees the full path. The CLI's request carries Cloudflare's added headers, including the client address. [S]

## Key findings and evidence

| Claim | Source |
|-------|--------|
| A published application route has a subdomain, a domain, optional path, and a service URL such as `http://localhost:8000`; routes are added in the dashboard under the tunnel | Create a remotely managed tunnel [S] |
| A path route sends the full path on to the service; it does not strip or rewrite it | Same page [S] |
| A multi-level subdomain needs an Advanced Certificate | Same page [S] |
| A tunnel's hostname uses a CNAME to `<UUID>.cfargotunnel.com` | DNS routing [S] |
| A remotely managed tunnel starts with a token, as an argument or the `TUNNEL_TOKEN` environment variable | Run parameters [S] |
| Replicas: one tunnel on many hosts, up to 100 connections (25 replicas); traffic goes to all processes of the tunnel; Cloudflare forwards each request to the geographically closest replica; no round-robin or hash steering | Deploy replicas; Tunnel availability [S] |
| Each connector opens four outbound-only connections to Cloudflare | Tunnel availability [S] |
| Proxy read timeout 125 s (524), proxy write timeout 30 s (524); with a tunnel both the Cloudflare layer and cloudflared's origin timeouts apply and the shorter wins | Connection limits [S] |
| Cloudflare adds request headers, including `CF-Connecting-IP`, `X-Forwarded-For` and `X-Forwarded-Proto` | HTTP headers [S] |
| Whether the dashboard creates the DNS record when a route is added; whether this account's plan changes any limit | Not stated for this account [G] |

## Limits and unknowns

Documentation was read; nothing was configured or called. Not established: whether an event stream passes unbuffered with comment lines (B-44); whether the plan or zone rules (WAF, bot settings) affect CLI traffic (B-43); whether adding a route creates DNS automatically and who may do it (B-45); how a second hostname in the same zone interacts with Rift's zone settings. [G]

## Research recommendation

**Recommendation:** adapt: add one published application route to the existing tunnel whose service URL is the agentbase API's private address, and run no second connector.
**Considered:** a second connector with the same token (rejected: closest-replica routing misroutes Rift's localhost route); a separate tunnel (kept as Q36 option B).
**Why / consequences:** no new connector or token, at the cost of one shared connector. A heartbeat under 125 seconds keeps streams open.
**Do not copy:** Rift's `localhost` service URL, and any assumption that the proxy never closes a quiet stream.

## Technical references

### Source documentation

See the Source line.

### File map

#### P0 — read first

| File / source | What question it helps verify |
|---------------|-------------------------------|
| [Create a remotely managed tunnel](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/get-started/create-remote-tunnel/) | Routes and service URLs |
| [Deploy replicas](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/configure-tunnels/tunnel-availability/deploy-replicas/) | Same tunnel on several hosts |
| [Connection limits](https://developers.cloudflare.com/fundamentals/reference/connection-limits/) | 125 and 30 second limits |

#### Skip

| Path / source | Why it is outside this question |
|---------------|---------------------------------|
| Private network, Access and WARP pages | agentbase uses public routes only |

### See also

[`RIFT_TUNNEL_AND_ECS_AS_DOCUMENTED.md`](RIFT_TUNNEL_AND_ECS_AS_DOCUMENTED.md) for how Rift's connector is placed. [`AGENTBASE_DEPLOYMENT_FIT.md`](AGENTBASE_DEPLOYMENT_FIT.md) for the client address and stream behavior in the code.
