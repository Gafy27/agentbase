#!/usr/bin/env bash
# Build, push and roll out one release (P7.1 D9): workers first, then the proxy, then the API. Rollback is
# `aws ecs update-service --task-definition <family>:<previous revision>` (see deploy/README.md).
#   ./deploy/release.sh <tag>        needs the .env values below in the environment (set -a; . ./.env; set +a)
set -euo pipefail
export AWS_REGION=us-east-2 AWS_PAGER=""
TAG=${1:?usage: release.sh <tag>}
: "${AGENTBASE_MODEL_PROXY_URL:?}" "${AGENTBASE_SUBSCRIPTION_USERS:?}" "${GOOGLE_CLIENT_ID:?}" \
  "${AGENTBASE_GITHUB_URL:?}" "${AGENTBASE_GITHUB_APP_ID:?}" "${AGENTBASE_GITHUB_APP_SLUG:?}" "${AGENTBASE_GITHUB_BOT_ID:?}" "${AGENTBASE_GITHUB_CLIENT_ID:?}"
# The public address the browser uses, the one Google's callback and the GitHub App's callback point at (deploy/README.md).
PUBLIC_URL=https://agentbase.rift.gripe
ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
REGISTRY=$ACCOUNT.dkr.ecr.$AWS_REGION.amazonaws.com
IMAGE=$REGISTRY/agentbase:$TAG
SECRET=arn:aws:secretsmanager:$AWS_REGION:$ACCOUNT:secret
CLUSTER=rift
SG=$(aws ec2 describe-security-groups --filters Name=group-name,Values=agentbase-tasks-sg --query 'SecurityGroups[0].GroupId' --output text)
SUBNETS=$(aws ecs describe-services --cluster $CLUSTER --services rift-api-tunnel --query 'services[0].networkConfiguration.awsvpcConfiguration.subnets' --output json | jq -c .)
NAMESPACE=ns-ksik2ogk3orhibeu

aws ecr get-login-password | docker login --username AWS --password-stdin "$REGISTRY" >/dev/null
docker build --platform linux/amd64 -t "$IMAGE" .
docker push "$IMAGE" >/dev/null

# secretArn(name) is resolved by name so the task definition holds the ARN, never a value (L2).
secretArn() { aws secretsmanager describe-secret --secret-id "agentbase/$1" --query ARN --output text; }
DB=$(secretArn db-url); KEY=$(secretArn vault-key)
GITHUB_KEY=$(secretArn github-app-key); GOOGLE_SECRET=$(secretArn google-client-secret)

# register <service> <port|0> <stop timeout> <desired> <env json> <secret names json> <command...>
register() {
  local svc=$1 port=$2 stop=$3 env=$4 secrets=$5; shift 5
  jq -n --arg svc "$svc" --arg image "$IMAGE" --argjson port "$port" --argjson stop "$stop" --argjson env "$env" --argjson secrets "$secrets" \
        --arg role "arn:aws:iam::$ACCOUNT:role/agentbase-ecs-execution" --arg region "$AWS_REGION" --args '
    { family: "agentbase-\($svc)", networkMode: "awsvpc", requiresCompatibilities: ["FARGATE"], cpu: "256", memory: "512",
      runtimePlatform: { cpuArchitecture: "X86_64", operatingSystemFamily: "LINUX" }, executionRoleArn: $role,
      containerDefinitions: [{ name: $svc, image: $image, essential: true, command: $ARGS.positional, stopTimeout: $stop,
        environment: ($env | to_entries | map({name: .key, value: .value})),
        secrets: ($secrets | to_entries | map({name: .key, valueFrom: .value})),
        portMappings: (if $port > 0 then [{containerPort: $port}] else [] end),
        logConfiguration: { logDriver: "awslogs", options: { "awslogs-group": "/ecs/agentbase-\($svc)", "awslogs-region": $region, "awslogs-stream-prefix": $svc } },
        healthCheck: (if $svc == "api" then { command: ["CMD", "node", "-e", "fetch(\"http://localhost:3000/health\").then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"], interval: 30, timeout: 5, retries: 3, startPeriod: 30 } else null end)
      } | with_entries(select(.value != null))] }' --args "$@" > "$TMPDIR/$svc.json"
  aws ecs register-task-definition --cli-input-json "file://$TMPDIR/$svc.json" --query 'taskDefinition.taskDefinitionArn' --output text
}

# rollout <service> <task definition arn> <desired> <registry service name or empty>
rollout() {
  local svc=agentbase-$1 td=$2 desired=$3 registry=$4
  local net="awsvpcConfiguration={subnets=$(echo "$SUBNETS" | jq -r 'join(",") | "[\(.)]"'),securityGroups=[$SG],assignPublicIp=ENABLED}"
  local deploy='deploymentCircuitBreaker={enable=true,rollback=true},minimumHealthyPercent=100,maximumPercent=200'
  if [ "$(aws ecs describe-services --cluster $CLUSTER --services $svc --query 'services[0].status' --output text)" = ACTIVE ]; then
    aws ecs update-service --cluster $CLUSTER --service $svc --task-definition "$td" --desired-count "$desired" --deployment-configuration "$deploy" --query 'service.serviceName' --output text
  else
    local reg=()
    [ -n "$registry" ] && reg=(--service-registries "registryArn=$(aws servicediscovery list-services --filters Name=NAMESPACE_ID,Values=$NAMESPACE,Condition=EQ --query "Services[?Name=='$registry'].Arn" --output text)")
    aws ecs create-service --cluster $CLUSTER --service-name $svc --task-definition "$td" --desired-count "$desired" --launch-type FARGATE \
      --network-configuration "$net" --deployment-configuration "$deploy" "${reg[@]}" --query 'service.serviceName' --output text
  fi
}

TMPDIR=$(mktemp -d); trap 'rm -rf "$TMPDIR"' EXIT
COMMON_SECRETS=$(jq -n --arg db "$DB" --arg key "$KEY" '{DATABASE_URL: $db, AGENTBASE_SECRET_KEY: $key}')
# The GitHub App's public identity, shared by every service that needs it. Its private key goes to the proxy only (P12.1 D6).
GITHUB_ENV=$(jq -n --arg url "$AGENTBASE_GITHUB_URL" --arg app "$AGENTBASE_GITHUB_APP_ID" --arg slug "$AGENTBASE_GITHUB_APP_SLUG" \
  --arg bot "$AGENTBASE_GITHUB_BOT_ID" --arg cid "$AGENTBASE_GITHUB_CLIENT_ID" \
  '{AGENTBASE_GITHUB_URL: $url, AGENTBASE_GITHUB_APP_ID: $app, AGENTBASE_GITHUB_APP_SLUG: $slug, AGENTBASE_GITHUB_BOT_ID: $bot, AGENTBASE_GITHUB_CLIENT_ID: $cid}')

WORKER=$(register worker 0 120 "$(jq -n --arg u "$AGENTBASE_MODEL_PROXY_URL" --arg subs "$AGENTBASE_SUBSCRIPTION_USERS" --argjson gh "$GITHUB_ENV" \
  '$gh + {AGENTBASE_MODEL_PROXY_URL: $u, AGENTBASE_SUBSCRIPTION_USERS: $subs}')" "$COMMON_SECRETS" node src/worker/main.ts)
PROXY=$(register proxy 3001 30 "$(jq -n --arg u "$AGENTBASE_MODEL_PROXY_URL" --arg subs "$AGENTBASE_SUBSCRIPTION_USERS" --argjson gh "$GITHUB_ENV" \
  '$gh + {PORT: "3001", AGENTBASE_MODEL_PROXY_URL: $u, AGENTBASE_SUBSCRIPTION_USERS: $subs}')" \
  "$(jq -n --arg k "$GITHUB_KEY" --argjson c "$COMMON_SECRETS" '$c + {AGENTBASE_GITHUB_APP_KEY: $k}')" node src/proxy/main.ts)
API=$(register api 3000 30 "$(jq -n --arg g "$GOOGLE_CLIENT_ID" --arg pub "$PUBLIC_URL" --argjson gh "$GITHUB_ENV" \
  '$gh + {PORT: "3000", AGENTBASE_CLIENT_IP_HEADER: "cf-connecting-ip", AGENTBASE_PUBLIC_URL: $pub, GOOGLE_CLIENT_ID: $g}')" \
  "$(jq -n --arg s "$GOOGLE_SECRET" --argjson c "$COMMON_SECRETS" '$c + {GOOGLE_CLIENT_SECRET: $s}')" node src/api/main.ts)

rollout worker "$WORKER" 2 ""
rollout proxy "$PROXY" 1 agentbase-proxy
rollout api "$API" 1 agentbase-api
aws ecs wait services-stable --cluster $CLUSTER --services agentbase-worker agentbase-proxy agentbase-api
echo "released $TAG"
