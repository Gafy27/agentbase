# Deploying agentbase on ECS (P7.1)

Three Fargate services in Rift's cluster `rift` (`us-east-2`), one image, new roles, group and secrets named `agentbase`:
`agentbase-api` (port 3000), `agentbase-proxy` (port 3001, the P10.1 model proxy that the worker needs) and `agentbase-worker`
(2 tasks, no port). No load balancer. Rift's tunnel connector reaches the two ports through Cloud Map names.

| Public hostname (Cloudflare, Rift's tunnel) | Service URL set on the route |
|---|---|
| `agentbase.rift.gripe` | `http://agentbase-api.rift.local:3000` |
| `agentbase-models.rift.gripe` | `http://agentbase-proxy.rift.local:3001` |

The routes are added by hand in the Cloudflare dashboard (Zero Trust, Networks, Tunnels, Rift's tunnel, Published application routes).
Also turn off caching and interactive challenges for both hostnames (P7.1 D6).

## First time

```
set -a; . ./.env; set +a            # DATABASE_URL and AGENTBASE_SECRET_KEY, stored once in Secrets Manager
./deploy/setup.sh                   # ECR, log groups, execution role, secrets, security group, Cloud Map names
./deploy/release.sh v1              # build, push, register, create the services
```

`DATABASE_URL` is the pooled string. Run `npm run bootstrap -- <org>` from your machine with the direct string for the schema and
the first org: it prints a key, so it never runs on ECS (D10). There is no migrate-only command yet; bootstrap migrates and also creates an org.

## Release and rollback

`./deploy/release.sh <tag>` with `.env` loaded. Tags are immutable, so every release needs a new one. It rolls out workers, proxy, then API,
with the circuit breaker on, and waits for steady state. `AGENTBASE_IMAGE_TAG` (the sandbox base image) is a plain environment value of the worker task.

Rollback: `aws ecs update-service --cluster rift --service agentbase-<api|worker|proxy> --task-definition agentbase-<name>:<previous revision>`.

## Logs and checks

`aws logs tail /ecs/agentbase-api --follow` (also `-worker`, `-proxy`; 30-day retention). `curl https://agentbase.rift.gripe/health` answers `{"ok":true}`.
A changed secret reaches a task on its next start: `aws ecs update-service ... --force-new-deployment`. The vault key never changes after first use.
