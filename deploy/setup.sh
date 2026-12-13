#!/usr/bin/env bash
# One-time AWS setup for P7.1 (D1, D4, D5, D10). Everything it creates is new and named agentbase; nothing of Rift's is changed.
# Reads DATABASE_URL, AGENTBASE_SECRET_KEY, GOOGLE_CLIENT_SECRET and AGENTBASE_GITHUB_APP_KEY from the environment (npm run's .env is
# not loaded here) and stores them in Secrets Manager. Safe to re-run: it skips what exists.
set -euo pipefail
export AWS_REGION=us-east-2 AWS_PAGER=""
: "${DATABASE_URL:?}" "${AGENTBASE_SECRET_KEY:?}" "${GOOGLE_CLIENT_SECRET:?}" "${AGENTBASE_GITHUB_APP_KEY:?}"
ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
RIFT_SG=sg-0e412bf39b263e699          # Rift's task group: the only source allowed in (the tunnel connector's task)
VPC=vpc-0cfc94a3e5b267cb6
NAMESPACE=ns-ksik2ogk3orhibeu         # rift.local, the Cloud Map namespace Rift already runs
ROLE=agentbase-ecs-execution

# ECR: immutable tags, old images expire.
aws ecr describe-repositories --repository-names agentbase >/dev/null 2>&1 || {
  aws ecr create-repository --repository-name agentbase --image-tag-mutability IMMUTABLE >/dev/null
  aws ecr put-lifecycle-policy --repository-name agentbase --lifecycle-policy-text \
    '{"rules":[{"rulePriority":1,"description":"keep 20","selection":{"tagStatus":"any","countType":"imageCountMoreThan","countNumber":20},"action":{"type":"expire"}}]}' >/dev/null
}

# Logs: 30 days.
for s in api worker proxy; do
  aws logs create-log-group --log-group-name /ecs/agentbase-$s 2>/dev/null || true
  aws logs put-retention-policy --log-group-name /ecs/agentbase-$s --retention-in-days 30
done

# Execution role: pulls the image, writes logs, reads agentbase/* secrets only (L3).
aws iam get-role --role-name $ROLE >/dev/null 2>&1 || {
  aws iam create-role --role-name $ROLE --assume-role-policy-document \
    '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"ecs-tasks.amazonaws.com"},"Action":"sts:AssumeRole"}]}' >/dev/null
  aws iam attach-role-policy --role-name $ROLE --policy-arn arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy
}
aws iam put-role-policy --role-name $ROLE --policy-name read-agentbase-secrets --policy-document \
  "{\"Version\":\"2012-10-17\",\"Statement\":[{\"Effect\":\"Allow\",\"Action\":\"secretsmanager:GetSecretValue\",\"Resource\":\"arn:aws:secretsmanager:$AWS_REGION:$ACCOUNT:secret:agentbase/*\"}]}"

# Secrets (D4): the vault key never changes after first use. The GitHub App's private key (P12.1 D6) and the Google client secret
# (P1.5) are secrets too; the proxy and the API read them, never the worker.
for pair in "db-url:$DATABASE_URL" "vault-key:$AGENTBASE_SECRET_KEY" "github-app-key:$AGENTBASE_GITHUB_APP_KEY" "google-client-secret:$GOOGLE_CLIENT_SECRET"; do
  name=agentbase/${pair%%:*}
  aws secretsmanager describe-secret --secret-id "$name" >/dev/null 2>&1 \
    || aws secretsmanager create-secret --name "$name" --secret-string "${pair#*:}" >/dev/null
done

# Security group (D5): port 3000 and 3001 from Rift's task group only; outbound open, as Rift's.
SG=$(aws ec2 describe-security-groups --filters Name=group-name,Values=agentbase-tasks-sg Name=vpc-id,Values=$VPC --query 'SecurityGroups[0].GroupId' --output text)
if [ "$SG" = None ]; then
  SG=$(aws ec2 create-security-group --group-name agentbase-tasks-sg --description "agentbase tasks: API and proxy ports from the Rift tunnel task only" --vpc-id $VPC --query GroupId --output text)
  aws ec2 authorize-security-group-ingress --group-id "$SG" --ip-permissions \
    "IpProtocol=tcp,FromPort=3000,ToPort=3001,UserIdGroupPairs=[{GroupId=$RIFT_SG}]" >/dev/null
fi

# Cloud Map names the tunnel's route points at (D5): agentbase-api.rift.local and agentbase-proxy.rift.local.
for s in api proxy; do
  aws servicediscovery list-services --filters Name=NAMESPACE_ID,Values=$NAMESPACE,Condition=EQ --query "Services[?Name=='agentbase-$s'].Id" --output text | grep -q . \
    || aws servicediscovery create-service --name agentbase-$s --namespace-id $NAMESPACE \
         --dns-config 'RoutingPolicy=MULTIVALUE,DnsRecords=[{Type=A,TTL=10}]' >/dev/null
done
echo "security group $SG; ECR $ACCOUNT.dkr.ecr.$AWS_REGION.amazonaws.com/agentbase"
