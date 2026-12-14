# P7.1 ECS deployment: the API and worker on Fargate, reached through Rift's Cloudflare Tunnel

Status: draft (architecture pass 1, 2026-12-02). Not reviewed. No D is BINDING. Gates Q36–Q45 open. Blockers B-41–B-51 open.
Extends: [P2.1](../phase-2/PHASE2_P2.1_TURN_WORKER.md) Q8 (hosting) and D1, D6, [P3.3](../phase-3/PHASE3_P3.3_CREDENTIALS.md) Q13 (secret store), [P1.3](../phase-1/PHASE1_P1.3_SESSION_API.md) B-4 (long streams), [P1.4](../phase-1/PHASE1_P1.4_USERS_AND_AUTH.md) D5 and B-27 (login handoff and TLS). It edits none of them.
Depends on: [P6.1](../phase-6/PHASE6_P6.1_PREDEFINED_BASE_IMAGE.md) for the sandbox image tag, [P5.1](../phase-5/PHASE5_P5.1_SHARED_SANDBOXES.md) for sandbox delete and idle rules.
Research: [Rift's tunnel and ECS as documented](indexing/RIFT_TUNNEL_AND_ECS_AS_DOCUMENTED.md), [tunnel routes and replicas](indexing/CLOUDFLARE_TUNNEL_ROUTES_AND_REPLICAS.md), [ECS Fargate behavior](indexing/ECS_FARGATE_SERVICE_BEHAVIOR.md), [Neon for the service](indexing/NEON_POSTGRES_FOR_THE_SERVICE.md), [how the code fits](indexing/AGENTBASE_DEPLOYMENT_FIT.md).

## Design explained

agentbase runs as two Amazon ECS services on Fargate, built from one container image. The API service answers the CLI. The worker service claims turns, drives sandboxes and pauses idle ones. Both read the same Neon Postgres database. Neither needs a load balancer. The API is reached through the Cloudflare Tunnel that Rift already runs: a new public hostname on that tunnel forwards to the API's private address inside the same VPC. Nothing in AWS accepts a connection from the internet. [pass 1]

For example, a developer runs the CLI with the service address set to `https://agentbase.rift.gripe`. The request goes to Cloudflare, down Rift's existing tunnel to the `cloudflared` sidecar in Rift's API task, and from there across the VPC to `agentbase-api` on port 3000. The API stores a message in Postgres and returns. A worker task claims the turn, starts the harness in a sandbox at E2B, Daytona or InstaBox, and stores the events. The CLI's event stream, held open through the same path, carries them back. If the worker task is replaced during a turn, the harness keeps running in its sandbox and another worker takes the turn over when the lease expires. [pass 1]

The design reuses Rift's decisions on purpose: Fargate on x86, Neon for Postgres, Secrets Manager for secrets, CloudWatch for logs and an ECR repository per service. The one new risk is that two products now share one connector, which [D5](#d5--the-api-is-published-as-a-new-route-on-the-existing-tunnel) states and Q36 lets the owner change. [pass 1]

## Context and scope

Rift documents its own deployment in its code space: ECS on Fargate in `us-east-2`, cluster `rift`, a Cloudflare Tunnel with the connector as a sidecar in the API task, Neon Postgres, Secrets Manager and an ALB that was deleted after the tunnel cutover on 2026-11-23. The documents are not a live inventory, and the tunnel's name and route list are not in them ([B-41](#unresolved-questions-and-blockers), [B-42](#unresolved-questions-and-blockers)). No AWS or Cloudflare call was made for this design. [pass 1]

In scope: the two services and their task definitions, Postgres, secrets, ingress through the tunnel, the login handoff, worker scaling and shutdown, build and deploy, logs, and where the Phase 6 base image fits. Out of scope: code, Terraform or any infrastructure file, multi-region, a web UI, and changes to Rift's own services. [pass 1]

## Goals and non-goals

**Goals**

- **G1 —** The API and worker run as managed Fargate services with no server to patch. [pass 1]
- **G2 —** The CLI reaches the API over HTTPS through Rift's tunnel, with no public load balancer and no inbound rule open to the internet. [pass 1]
- **G3 —** A worker restart or deploy loses no turn. [pass 1]
- **G4 —** An operator can build, deploy, roll back and read logs from a written procedure. [pass 1]

**Non-goals**

- Autoscaling on load in v1 (Q40). A staging environment. A second region. Changing Rift's tunnel, routes or services. Hosting the sandbox providers. Terraform or CloudFormation.

## Responsibilities and dependencies

| Part | Owns and hides | Caller-visible behavior | Depends on, and why |
|------|----------------|-------------------------|---------------------|
| `agentbase-api` service | The session API, login page and token routes | HTTPS on the new hostname, one origin port inside the VPC | Rift's tunnel connector; Neon |
| `agentbase-worker` service | Turn claiming, lease renewal, idle sweep, reconcile, provider calls | No port; turns advance and sandboxes pause | Neon; provider keys; the sandbox image tag |
| Service image | The API and worker code and their runtime | One image, two start commands | ECR |
| Rift's tunnel | Edge TLS, the public hostname, the connector | A route from the hostname to the API | Cloudflare account, Rift's API task |
| Secrets | Database address, vault key, provider keys | Injected as environment values at task start | Secrets Manager, execution role |
| Operator procedure | Build, push, deploy, bootstrap, rollback | A written, repeatable sequence | All of the above |

## Decisions and rationale

### D1 — Same account, region and VPC as Rift, with agentbase's own roles, group and secrets

agentbase runs in Rift's AWS account and `us-east-2`, in the VPC and subnets Rift's API already uses, because the tunnel's connector must reach the API by a private address. The services may share Rift's ECS cluster, named `rift`. They do not share Rift's execution role, security group or secrets. The roles, the group and the secrets carry the name `agentbase`. Whether to use a separate cluster, role or account is Q38. [pass 1]

### D2 — Two Fargate services from one image

Both services run on Fargate, x86-64, in awsvpc mode, as Rift's services do. The table describes the task definitions in prose; sizes are starting points that nobody has measured (B-49). [pass 1]

| | `agentbase-api` | `agentbase-worker` |
|---|-----------------|--------------------|
| Task definition family | `agentbase-api` | `agentbase-worker` |
| Containers | One, `api`, essential | One, `worker`, essential |
| Command | The image's API start command | The image's worker start command |
| Port | 3000, reachable only from the connector (D5) | None |
| CPU and memory | 256 units, 512 MiB (proposed, as Rift's API) | 256 units, 512 MiB (proposed) |
| Environment values | Port | The sandbox image tag ([P6.1](../phase-6/PHASE6_P6.1_PREDEFINED_BASE_IMAGE.md) D3); provider settings that are not secret |
| Secrets | Database address; vault key | Database address; vault key; provider keys (D4) |
| Health check | A command-style container check on a liveness route (B-46) | None in v1; ECS replaces a task whose container exits |
| Stop timeout | 30 seconds | 120 seconds, the Fargate maximum (D8) |
| Desired count | 1 | 2 (Q40) |
| Logs | Log group `/ecs/agentbase-api` | Log group `/ecs/agentbase-worker` |
| Task role | None; the code calls no AWS API | None |
| Load balancer | None | None |

Both services use the same image and tag, so a release changes one number. The API and the worker are separate services so each can restart, scale and fail alone. [pass 1]

### D3 — Postgres on Neon, a new database, pooled connections

Rift runs on Neon in the same region, so agentbase gets a new database there, in the same Neon project or account unless Q39 says otherwise. The API and worker use the pooled connection string. Schema work and the first-organization command use the direct string. The code's claims use row locks inside a transaction and do not use `LISTEN`, which a pooled connection does not support ([Neon pooling](https://neon.com/docs/connect/connection-pooling)); the notifications of [P2.1](../phase-2/PHASE2_P2.1_TURN_WORKER.md) D6 would need a direct connection if they are built. Each worker polls the database every 250 ms, so the database never reaches Neon's idle scale-to-zero while a worker runs; this is a cost, not a fault. [pass 1]

### D4 — Secrets come from Secrets Manager and reach the task as environment values

The task definitions hold no secret value. They name Secrets Manager entries, which the execution role reads when the task starts, as Rift's definitions do. The entries are the database address, the 32-byte vault key and one entry with the three provider keys as separate fields. Only the worker receives the provider keys, so the internet-facing API cannot create or read a sandbox. For that to hold, deleting a sandbox through the API marks it deleted and the worker's reconciler destroys the instance (P5.1 D6); Q44 asks the owner to confirm. A secret that changes reaches a task only on its next start, so changing one means forcing a new deployment. The vault key never changes after first use, because stored subscription tokens cannot be opened without it, and v1 has no rotation. The tasks have no task role. [pass 1]

### D5 — The API is published as a new route on the existing tunnel

The tunnel Rift runs is remotely managed: its connector starts from a token, and its routes live at Cloudflare. A new published application route sends one new hostname to the service URL `http://agentbase-api.rift.local:3000`, a Cloud Map name in the namespace Rift already uses for lakeFS. The existing connector in Rift's API task dials that address across the VPC. No new `cloudflared` runs and no load balancer exists. The agentbase security group admits port 3000 only from Rift's task group, and agentbase tasks are not members of Rift's group, so they cannot reach lakeFS's port. The tasks keep a public address for outbound traffic only, as Rift's do. [pass 1]

A second connector for the same tunnel inside the agentbase task is rejected. Cloudflare sends each request to the closest replica with no steering, so Rift's route to `localhost:3000` would sometimes land where nothing listens ([replicas](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/configure-tunnels/tunnel-availability/)). A separate tunnel with its own connector is the isolated alternative (Q36). The price of the proposed default is coupling: if Rift's API task restarts, agentbase streams drop too. The hostname is Q37. [pass 1]

### D6 — What the edge does to requests

Cloudflare ends TLS for the browser and the CLI, so `Secure` cookies and HTTPS work, which answers [P1.4](../phase-1/PHASE1_P1.4_USERS_AND_AUTH.md) B-27 for this host. Between Cloudflare and the origin the hop is plain HTTP inside the VPC. Cloudflare closes a proxied request that gets no response within 125 seconds and one that stalls on writing for 30 seconds ([limits](https://developers.cloudflare.com/fundamentals/reference/connection-limits/)), so the event stream sends a comment line every 20 seconds, whatever the database poll interval. The CLI still reconnects with the last event id ([P4.1](../phase-4/PHASE4_P4.1_CLI.md) D3). The hostname bypasses caching and browser challenges, which Rift's own ingress safeguards require for its API. The API takes the client address from the `CF-Connecting-IP` header only because the security group lets only the connector reach it; without that, every login attempt would share the connector's address in the login throttle (B-47). [pass 1]

### D7 — The CLI login handoff works unchanged through the hostname

The CLI opens the browser at the login page on the hostname, with a redirect to a loopback listener. The browser submits the form to the same host. The API answers with a redirect to the loopback address and a one-time code, and the CLI trades the code for a token over HTTPS to the hostname. Nothing in the redirect depends on Cloudflare. The API accepts only loopback redirect targets, so a code cannot be sent to another host. Any security policy added to the login page must allow the form's redirect to loopback, because Rift met a form-action rule that blocked a redirect after its Google sign-in. No cookie is sent to the loopback address. [pass 1]

### D8 — Workers are stateless; a lease and a stop timeout make deploys safe

A worker runs one turn at a time, so the number of worker tasks is the number of concurrent turns. A claim takes a 30-second lease that the turn renews. The idle sweep runs every 60 seconds and the reconcile every 5 minutes, and both are safe in every worker at once. On a stop request, ECS sends a termination signal and then a kill after the stop timeout, at most 120 seconds on Fargate ([ECS](https://docs.aws.amazon.com/AmazonECS/latest/APIReference/API_ContainerDefinition.html)). The worker stops claiming and finishes its turn if it can. If the kill comes first, the harness still runs inside its sandbox, and another worker reattaches when the lease runs out ([P2.1](../phase-2/PHASE2_P2.1_TURN_WORKER.md) D2, D3). The worker service deploys with a minimum healthy percent of 100 and a maximum of 200, so new tasks start before old ones stop ([ECS rolling update](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/deployment-type-ecs.html)). Scaling is a fixed count in v1; scaling on queue depth is Q40. [pass 1]

### D9 — Build once, push to ECR, deploy by hand

A single service image is built for linux/amd64 and tagged with the commit id. It is pushed to a new private ECR repository with immutable tags and a lifecycle rule that expires old images ([tag immutability](https://docs.aws.amazon.com/AmazonECR/latest/userguide/image-tag-mutability.html), [lifecycle rules](https://docs.aws.amazon.com/AmazonECR/latest/userguide/LifecyclePolicies.html)). The operator then registers a task definition revision per service with the new tag and updates the services, workers first and the API second, so nothing the API accepts is unprocessable. Schema changes are additive and run first, from the operator's machine over the direct connection. Both services use the ECS deployment circuit breaker with rollback ([ECS](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/deployment-circuit-breaker.html)). A rollback is the previous task definition revision. The recipe for the service image, a migrate-only step and a build-id field do not exist yet (B-48). By-hand versus CI is Q41, and where the first-organization command runs is Q42. [pass 1]

### D10 — Logs go to CloudWatch, with no secret in them

Each container writes to its own CloudWatch log group through the `awslogs` driver, with a 30-day retention set on creation. The connector's logs stay in Rift's `/ecs/rift-tunnel`. The first-organization command prints the new API key once, so it never runs where its output is captured; it runs on the operator's machine. A running connector says nothing about whether the API is up, so the API needs its own check (Q45). [pass 1]

### D11 — The Phase 6 base image is a separate artifact with one shared setting

The service image runs the control plane in ECS. The sandbox base image runs in the providers and is built and published by [P6.1](../phase-6/PHASE6_P6.1_PREDEFINED_BASE_IMAGE.md). They share nothing but the operator's habits. The one link is the image tag, a plain environment value in the worker task definition, so a tag bump is a worker redeploy and happens after the image exists on every provider (P6.1 D5). Existing sandboxes keep their old image whatever is deployed. The same ECR can host the pushed base image, with a separate private repository; ECR passwords last 12 hours ([ECR authentication](https://docs.aws.amazon.com/AmazonECR/latest/userguide/registry_auth.html)), which matters to a provider that stores a registry login (B-51). The InstaBox snapshot is made by an operator import in P6.1 D4 but by the worker at first use in the code (Q43). [pass 1]

## Invariants

- **L1 —** Nothing in AWS accepts a connection from the internet for agentbase; the only inbound path is the tunnel connector to port 3000. [pass 1]
- **L2 —** No secret value appears in a task definition, an image, a build log or a CloudWatch log. [pass 1]
- **L3 —** agentbase tasks cannot reach lakeFS, Rift's database or Rift's secrets. [pass 1]
- **L4 —** A turn survives the loss of its worker task. [pass 1]

## Unresolved questions and blockers

| Id | Assumption or unknown | Source or evidence gap | Affected decision / blocked work | Resolution needed |
|----|-----------------------|------------------------|----------------------------------|-------------------|
| Q8 | Answered here as a proposal: containers on ECS Fargate with Neon Postgres | Owned by P2.1; matches what Rift runs | All | Owner gate in P2.1 |
| Q13 | Answered here as a proposal: AWS Secrets Manager | Owned by P3.3; matches Rift | D4 | Owner gate in P3.3 |
| Q36 | Publish the API on Rift's existing tunnel through its connector (proposed, as asked), or run a separate tunnel with its own connector in the agentbase task | One connector serves both products, so a Rift task restart drops agentbase; a separate tunnel avoids that and costs one more token and sidecar | D5 | Owner gate: A same tunnel; B separate tunnel |
| Q37 | The hostname is `agentbase.rift.gripe` (proposed) | The `rift.gripe` zone and tunnel are documented in Rift's space; a hostname elsewhere needs its own zone | D5, D6 | Owner gate: pick the hostname |
| Q38 | Share Rift's cluster and VPC with agentbase's own roles, group and secrets (proposed), or a separate cluster, or a separate account | The connector needs a private path to the API; Rift's execution role reads Rift's secrets | D1 | Owner gate: A shared cluster; B separate cluster; C separate account |
| Q39 | A new database in Rift's Neon project (proposed), a separate Neon project, or RDS | Rift uses Neon in `us-east-2`; no RDS in Rift's documents | D3 | Owner gate: A Rift's Neon; B separate Neon; C RDS |
| Q40 | Two workers, fixed (proposed), or autoscale on queue depth, or several worker processes per task | One turn at a time per worker; no queue metric exists; CPU is a poor signal because workers mostly wait | D8 | Owner gate: A fixed count; B queue-depth scaling; C several processes per task |
| Q41 | The operator builds and deploys by hand from a written procedure (proposed), or CI does | CI needs AWS and registry rights in CI; Rift's runbook is by hand | D9 | Owner gate: A by hand; B CI |
| Q42 | The first-organization command and migrations run from the operator's machine over the direct Neon connection (proposed), or as a one-off ECS task | The command prints the API key; an ECS task's output goes to CloudWatch | D9, D10 | Owner gate: A operator machine; B one-off task with the key not logged |
| Q43 | The operator imports the InstaBox snapshot before a tag bump, as P6.1 D4 says (proposed), or the worker bakes it at first use, as the code does | The code makes the snapshot in a worker with a 30-minute limit, which holds a one-turn worker and needs image-write rights on the worker's key | D11, P6.1 D4 | Owner gate: A operator import; B worker bake |
| Q44 | Only workers get provider keys, and API sandbox delete marks the record while the reconciler destroys the instance (proposed), or the API also holds provider keys | P5.1 D6 and D7 allow either; the API is the internet-facing process | D4 | Owner gate: A workers only; B both |
| Q45 | A CloudWatch alarm on each service's running count plus Cloudflare's tunnel notifications (proposed), or also an external probe of the hostname | A connected tunnel can be up while the API is down (Rift spec 003) | D10 | Owner gate: A alarms; B alarms and probe |
| B-41 | The tunnel's name and its current route list are not documented | Rift's documents give the token secret name, hostnames and the DNS target; the tunnel is remotely managed, so the routes live at Cloudflare and were not read | D5 | Read the tunnel's routes in the Cloudflare dashboard |
| B-42 | Whether Rift's deployment still matches its documents | The documents date from 2026-11-23, say the old API service may still run idle, and call parts of their own README out of date; no AWS call was made | D1, D5 | A read-only check of the cluster, services and secrets |
| B-43 | Whether the Cloudflare plan and zone settings for `rift.gripe` allow CLI traffic and long streams on a second hostname | Rift says to confirm WAF, rate limits and plan; none is recorded | D6 | Zone and plan settings |
| B-44 | Whether event streams pass through the tunnel unbuffered and survive the 125-second limit | Rift lists its own streaming as unverified | D6 | One streaming test through the hostname |
| B-45 | Who can add the route and whether its DNS record is created automatically | Rift's agent could not read or change tunnel routes; Gabriel added the route in the dashboard | D5 | The dashboard step by Gabriel |
| B-46 | The API has no liveness route and an unknown unauthenticated path returns 401; the worker has no health signal | Code on GitHub main (4fedbf1) | D2, D9 | A route and a worker signal in the build phase |
| B-47 | The login throttle keys on the socket address, which behind the tunnel is the connector | `src/auth/routes.ts`; Cloudflare documents `CF-Connecting-IP` | D6 | A decision to trust the header on this path |
| B-48 | No service Dockerfile, no migrate-only command and no build-id field exist; the minimum Node 22 minor that runs the TypeScript files unflagged is unchecked | Repository tree; `package.json` scripts call Node on `.ts` files | D9 | The build phase and a Node version check |
| B-49 | CPU and memory of an API task and a worker task are unmeasured | Rift's sizes are a starting point, not evidence | D2 | A measured run |
| B-50 | Where the model proxy runs and how provider sandboxes reach it | P3.3 D3 names a proxy; no process or route exists, and sandboxes sit outside the VPC | D5 | P3.3 build design; likely a path on the same hostname |
| B-51 | Whether InstaBox's import and Daytona accept an ECR password that lasts 12 hours | Daytona lists ECR as a registry; InstaBox's import takes a username and password; neither says | D11 | Provider docs or one test |

## Relevant cross-cutting concerns

**Blast radius.** Sharing Rift's connector ties two products' availability together (Q36). **Cost.** Two small tasks add compute and a public address each at Rift's documented rates, and removing the load balancer saved Rift its cost; no new load balancer is added. **Secrets.** The vault key and provider keys are the sensitive items; the API holds only the first. **Operations.** Everything in v1 is by hand, which keeps the build small and the procedure auditable. [pass 1]

## Changelog

| Pass | Date | Status | Ids | Change | Rejected | Picked by |
|------|------|--------|-----|--------|----------|-----------|
| 1 | 2026-12-02 | draft | G1–G4, D1–D11, L1–L4, Q36–Q45, B-41–B-51 | New phase: deploy the API and worker on ECS Fargate behind Rift's Cloudflare Tunnel; extends P2.1 Q8, P3.3 Q13, P1.3 B-4, P1.4 D5 and B-27 without editing them | D5: a second connector on the same tunnel, which would misroute Rift's localhost route; a public ALB, which Rift removed. D3: RDS, which Rift does not use. D4: secrets in task environment values, which would put them in the task definition | owner, asked for a phase to deploy on ECS with the same Cloudflare Tunnel as Rift (NAV-11); D5's Cloud Map origin, D6's 20-second heartbeat, D8's counts and D10's 30-day retention proposed by designer, not reviewed |
