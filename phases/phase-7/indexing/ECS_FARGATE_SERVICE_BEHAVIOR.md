# ECS on Fargate: stop, secrets, deploys, logs, discovery and registries for two services

**Kind:** module
**Source:** AWS documentation, read 2026-12-02: [task definition parameters](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/task_definition_parameters.html), [ContainerDefinition API](https://docs.aws.amazon.com/AmazonECS/latest/APIReference/API_ContainerDefinition.html), [task lifecycle](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/task-lifecycle-explanation.html), [Secrets Manager secrets](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/secrets-envvar-secrets-manager.html), [task execution role](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/task_execution_IAM_role.html), [task role](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/task-iam-roles.html), [rolling update](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/deployment-type-ecs.html), [circuit breaker](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/deployment-circuit-breaker.html), [container health checks](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/healthcheck.html), [service discovery](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/service-discovery.html), [awslogs](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/using_awslogs.html), [awsvpc networking](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/task-networking-awsvpc.html), [service auto scaling](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/service-auto-scaling.html), [ECR tag immutability](https://docs.aws.amazon.com/AmazonECR/latest/userguide/image-tag-mutability.html), [ECR lifecycle policies](https://docs.aws.amazon.com/AmazonECR/latest/userguide/LifecyclePolicies.html), [ECR registry authentication](https://docs.aws.amazon.com/AmazonECR/latest/userguide/registry_auth.html).
**Concerns:** the task definitions, secrets, shutdown, deploy and log choices of P7.1 D2, D4, D8–D10; B-46, B-49, B-51.
**Verdict axis:** live
**Status:** draft

**Question:** What do ECS and Fargate document about stopping a task, injecting secrets, rolling out a new version, logging, private discovery and image registries, as they apply to an API service and a worker service?

## Answer in plain language

When ECS stops a task it sends the container's stop signal, SIGTERM by default, then SIGKILL after the stop timeout. On Fargate that timeout is 2 to 120 seconds and defaults to 30. Secrets listed in a task definition are read by the task execution role when a container starts and handed over as environment values; a changed secret reaches a task only when a new task starts, for example on a forced deployment. A rolling update keeps the number of healthy tasks between a minimum and a maximum percent. A circuit breaker can stop a failing deployment and roll it back. A task with the awsvpc mode has its own network interface and security group, and containers in one task talk over localhost. Cloud Map service discovery gives a service a private DNS name. [S]

## Why it matters for this project

The 120-second ceiling is shorter than a turn, so a worker cannot always finish its turn before the kill; the lease and the detached harness cover that (P7.1 D8). Secrets that change need a redeploy, which shapes the vault key rule. The private DNS name is what the tunnel's route points at. [I]

## How it works

An operator registers a new task definition revision with a new image tag and updates the service. ECS starts new tasks and waits for them, keeps old ones until the minimum healthy percent allows stopping them, then sends each old task its stop signal. The worker handles the signal by finishing the turn it holds. After the timeout the kill arrives. If the circuit breaker sees repeated failures it returns the service to the last good revision. [S]

## Key findings and evidence

| Claim | Source |
|-------|--------|
| Stop signal is SIGTERM unless the image sets another; SIGKILL follows after the stop timeout | Task lifecycle [S] |
| Fargate stop timeout: 2–120 seconds, default 30, platform version 1.3.0 or later | ContainerDefinition API [S] |
| A secret is injected as an environment value when the container starts; an update or rotation is not seen by a running container; launch a new task or force a new deployment | Secrets Manager secrets [S] |
| A secret can be referenced whole or by one JSON key; the execution role needs extra Secrets Manager permission | Same page; task execution role [S] |
| The task role is for application code that calls other AWS services; the execution role is for pulling images and fetching secrets | Task role; task execution role [S] |
| Rolling update uses a minimum healthy percent and a maximum percent of the desired count | Rolling update [S] |
| The circuit breaker detects failed deployments and can roll back | Circuit breaker [S] |
| A container health check runs a command, either direct or through the shell | Container health checks [S] |
| awsvpc gives each task its own network interface and security groups; containers in a task share localhost; a public address can be assigned in a public subnet | awsvpc networking; Fargate task networking [S] |
| Cloud Map service discovery is available in `us-east-2`; it creates a private DNS namespace and a Route 53 private zone; VPC DNS attributes must be on | Service discovery [S] |
| The `awslogs` driver sends container standard output and error to CloudWatch Logs | awslogs [S] |
| ECR can make tags immutable for a repository; lifecycle rules expire images; a regional login password lasts 12 hours | ECR pages [S] |
| Service auto scaling supports target tracking policies and a minimum capacity that may be zero | Service auto scaling [S] |

## Limits and unknowns

Documentation only. CPU and memory needs of the two services are unmeasured. How many seconds a typical turn takes, and how often a deploy would hit one, is not known. Whether a provider accepts an ECR password for its registry login is not documented (B-51). Whether an ECS health check suits the worker without code to expose its state is unresolved (B-46). [G]

## Research recommendation

**Recommendation:** adopt the stop timeout of 120 seconds for workers, secrets through the execution role, rolling deploys at 100 and 200 percent, the circuit breaker with rollback, and `awslogs`; adapt scaling to a fixed count first.
**Considered:** scaling the worker on CPU (a weak signal for a mostly waiting process); a task role for the vault key (the key is a value, not an AWS permission).
**Why / consequences:** the service gets safe deploys with no new components. Cost: a worker task shared by a deploy may be killed mid-turn, which the lease absorbs.
**Do not copy:** Rift's shared execution role and shared security group.

## Technical references

### Source documentation

See the Source line.

### File map

#### P0 — read first

| File / source | What question it helps verify |
|---------------|-------------------------------|
| [ContainerDefinition API](https://docs.aws.amazon.com/AmazonECS/latest/APIReference/API_ContainerDefinition.html) | Stop timeout on Fargate |
| [Secrets Manager secrets](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/secrets-envvar-secrets-manager.html) | Injection and the no-refresh rule |

#### Skip

| Path / source | Why it is outside this question |
|---------------|---------------------------------|
| Service Connect, EC2 launch type, Windows tasks | Not used |

### See also

[`RIFT_TUNNEL_AND_ECS_AS_DOCUMENTED.md`](RIFT_TUNNEL_AND_ECS_AS_DOCUMENTED.md) for how Rift applies the same features.
