# Infra — dev & staging on ECS Fargate

CDK app provisioning a shared VPC, one RDS Postgres instance, one ElastiCache
Redis node, and two ECS Fargate services behind their own Application Load
Balancers (dev, staging) — replacing Amplify Hosting for these two
environments so RDS/Redis can be fully private (see
`scale-architecture-recommendations.md` for why Amplify Hosting couldn't do
this).

This started on AWS::ECS::ExpressGatewayService ("ECS Express Mode",
announced Nov 2025) but moved to the plain, long-established
`ApplicationLoadBalancedFargateService` pattern after Express Mode's own
first-deployment rollback path proved to have a reproducible bug (three
unrelated root causes — a security-group gap, an IAM propagation race, and
a Docker HOSTNAME-bind issue — each independently led to the same
unrecoverable "No rollback candidate was found to run the rollback" stuck
stack, with no CDK-exposed way to adjust health-check grace period or
disable the deployment circuit breaker).

Prod is intentionally **not** defined here yet — see `bin/app.ts`.

## One-time setup (in order)

All of this needs valid AWS credentials for the new account — run these
from a shell with `aws sts get-caller-identity` succeeding.

### 1. Bootstrap CDK

```
npx cdk bootstrap aws://<ACCOUNT_ID>/ap-south-1
```

### 2. Deploy network, data, and CI/CD stacks

```
cd infra
npm install
npx cdk deploy HappyBusRide-Network HappyBusRide-Data HappyBusRide-CiCd
```

This creates the VPC, the RDS instance (with `happybusride_dev` as its
initial database), the Redis node, the SSM-only bastion, the shared ECR
repo, and the GitHub Actions OIDC role.

### 3. Push an initial image

The ECS service needs an image to exist in ECR *before* its first deploy —
it can't be created pointing at nothing. From the repo root:

```
aws ecr get-login-password --region ap-south-1 | docker login --username AWS --password-stdin <ACCOUNT_ID>.dkr.ecr.ap-south-1.amazonaws.com
docker build --platform linux/amd64 -t <ACCOUNT_ID>.dkr.ecr.ap-south-1.amazonaws.com/happybusride:latest .
docker push <ACCOUNT_ID>.dkr.ecr.ap-south-1.amazonaws.com/happybusride:latest
```

`--platform linux/amd64` is required when building from an Apple Silicon
Mac — Fargate tasks expect `linux/amd64` by default, and a locally-built
arm64 image fails at task startup with `CannotPullContainerError: ...
does not contain descriptor matching platform 'linux/amd64'`.

### 4. Deploy the two service stacks

```
npx cdk deploy HappyBusRide-Service-dev HappyBusRide-Service-staging
```

Each service will come up but **fail its health check** until step 5 is
done — `DATABASE_URL` is still a placeholder at this point.

### 5. Create the staging database + per-env app users (via the bastion)

The RDS instance has no public endpoint, so this goes through the SSM
bastion's port-forwarding instead of a direct connection.

```
INSTANCE_ID=$(aws ec2 describe-instances --filters "Name=tag:aws:cloudformation:stack-name,Values=HappyBusRide-Data" "Name=instance-state-name,Values=running" --query "Reservations[0].Instances[0].InstanceId" --output text)

aws ssm start-session \
  --target "$INSTANCE_ID" \
  --document-name AWS-StartPortForwardingSessionToRemoteHost \
  --parameters '{"host":["<RDS_ENDPOINT_FROM_DATASTACK_OUTPUT>"],"portNumber":["5432"],"localPortNumber":["15432"]}'
```

Leave that running, and in another terminal (needs the master password —
`aws secretsmanager get-secret-value --secret-id <HappyBusRide-Data's dbSecret ARN>`):

```
psql "host=localhost port=15432 dbname=happybusride_dev user=happybusride_admin sslmode=require"
```

```sql
CREATE DATABASE happybusride_staging;
CREATE USER happybusride_dev_app WITH PASSWORD '<generate a long random one>';
CREATE USER happybusride_staging_app WITH PASSWORD '<generate a different long random one>';
GRANT ALL PRIVILEGES ON DATABASE happybusride_dev TO happybusride_dev_app;
\c happybusride_staging
GRANT ALL PRIVILEGES ON DATABASE happybusride_staging TO happybusride_staging_app;
```

Then update each environment's app secret with the real connection string
(this is the field `ServiceStack` already wired the task to read from):

```
aws secretsmanager put-secret-value --secret-id happybusride/dev/app-secrets \
  --secret-string '{"DATABASE_URL":"postgresql://happybusride_dev_app:<password>@<RDS_ENDPOINT>:5432/happybusride_dev?sslmode=require","REDIS_URL":"redis://<REDIS_ENDPOINT>:6379/0","AUTH_SECRET":"<keep the auto-generated value already in the secret>"}'
```

(repeat for `happybusride/staging/app-secrets` with the staging user/db/`redisDbIndex 1`)

Force both services to pick up the new secret values:

```
aws ecs update-service --cluster happybusride-dev-v2 --service happybusride-dev-v2 --force-new-deployment
aws ecs update-service --cluster happybusride-staging-v2 --service happybusride-staging-v2 --force-new-deployment
```

### 6. Wire up GitHub Actions

In the repo's Settings → Secrets and variables → Actions → Variables, add:

- `AWS_ACCOUNT_ID` — the new account's 12-digit ID.

That's the only configuration needed — `.github/workflows/deploy.yml`
assumes `happybusride-github-actions-deploy` via OIDC, no stored AWS keys.

## Ongoing

Push to `develop` → builds, pushes to ECR, redeploys `HappyBusRide-Service-dev`.
Push to `main` → same for staging. Prod stays out of this entirely until
it's defined and deployed deliberately.

## Notes from getting this running the first time

- **Build for `linux/amd64` explicitly.** An Apple Silicon Mac's `docker
  build` defaults to arm64; Fargate tasks expect amd64 by default and fail
  at task startup (`CannotPullContainerError: ... does not contain
  descriptor matching platform 'linux/amd64'`) if the image doesn't match.
  Both the manual build command (step 3 above) and
  `.github/workflows/deploy.yml` pass `--platform linux/amd64` for this.
- **`assignPublicIp: true` is required** on the Fargate service. This VPC
  has no NAT gateway (by design, for cost), so without a public IP of
  their own, tasks can't reach Secrets Manager or ECR over the internet
  gateway — secret retrieval hangs and times out
  (`ResourceInitializationError: unable to pull secrets ...`).
- **`ApplicationLoadBalancedFargateService`'s `securityGroups` prop only
  covers the Fargate tasks.** If you don't also pass `loadBalancer`
  (pre-built, reusing the same security group), the pattern auto-creates a
  separate SG for the ALB and wires an ingress rule from it back into
  whatever SG the service uses — if that SG lives in an earlier-deployed
  stack (as `appSecurityGroup` does here, in `NetworkStack`), that's a
  CDK cross-stack dependency cycle. `ServiceStack` builds the ALB itself
  with `securityGroup: appSecurityGroup` to avoid this, which is also why
  `NetworkStack` has an explicit port-80-from-anywhere ingress rule — the
  pattern would normally add that automatically to its own SG.
- **Next.js standalone mode's `server.js` binds to `process.env.HOSTNAME`
  if it's set**, falling back to `0.0.0.0` only when it's unset — and
  Docker/Fargate both set `HOSTNAME` automatically to the container's own
  hostname. Without `ENV HOSTNAME=0.0.0.0` in the Dockerfile (already
  there), the server binds to a specific, often-unroutable address and
  nothing external — including ALB health checks — can reach it.
