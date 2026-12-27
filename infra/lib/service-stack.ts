import { Stack, StackProps, RemovalPolicy, Duration, CfnOutput } from "aws-cdk-lib";
import { Construct } from "constructs";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import * as ecs from "aws-cdk-lib/aws-ecs";
import * as ecsPatterns from "aws-cdk-lib/aws-ecs-patterns";
import * as elbv2 from "aws-cdk-lib/aws-elasticloadbalancingv2";
import * as acm from "aws-cdk-lib/aws-certificatemanager";
import * as ecr from "aws-cdk-lib/aws-ecr";
import * as iam from "aws-cdk-lib/aws-iam";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import * as logs from "aws-cdk-lib/aws-logs";

export interface ServiceStackProps extends StackProps {
  envName: "dev" | "staging";
  vpc: ec2.Vpc;
  appSecurityGroup: ec2.SecurityGroup;
  ecrRepo: ecr.IRepository;
  /** Set via `-c imageTag=<sha>` by the GitHub Actions deploy step. Defaults
   * to "latest" for the very first deploy — see infra/README.md: an image
   * tagged "latest" has to exist in the repo *before* this stack's first
   * `cdk deploy`, or service creation fails with no image to pull. */
  imageTag: string;
  dbSecret: secretsmanager.ISecret;
  dbEndpoint: string;
  dbName: string;
  redisEndpoint: string;
  redisPort: string;
  redisDbIndex: number;
  /** ACM cert (DNS-validated against Squarespace-hosted DNS, not Route53 —
   * requested and validated out of band) covering both dev.happybusride.com
   * and staging.happybusride.com. Same cert reused by both ServiceStacks. */
  certificateArn: string;
}

/**
 * Standard ECS Fargate Service + Application Load Balancer, via the
 * well-established `ApplicationLoadBalancedFargateService` L3 pattern.
 *
 * This replaces an earlier attempt built on AWS::ECS::ExpressGatewayService
 * ("ECS Express Mode", announced Nov 2025). That abstraction repeatedly hit
 * what looks like a genuine bug in its own first-deployment rollback path —
 * three different root triggers (a security group with no inbound rule, an
 * IAM role-propagation race, and a Next.js standalone Docker HOSTNAME-bind
 * bug) each independently led to the same unrecoverable "No rollback
 * candidate was found to run the rollback" stuck-stack failure, with no
 * CDK-exposed property to adjust health-check grace period or disable the
 * deployment circuit breaker. The plain pattern used here exposes both,
 * and is a mature, long-supported ECS deployment model.
 */
export class ServiceStack extends Stack {
  public readonly service: ecsPatterns.ApplicationLoadBalancedFargateService;

  constructor(scope: Construct, id: string, props: ServiceStackProps) {
    super(scope, id, props);

    const {
      envName,
      vpc,
      appSecurityGroup,
      ecrRepo,
      imageTag,
      dbSecret,
      dbEndpoint,
      dbName,
      redisEndpoint,
      redisPort,
      redisDbIndex,
      certificateArn,
    } = props;

    const certificate = acm.Certificate.fromCertificateArn(this, "Certificate", certificateArn);

    const cluster = new ecs.Cluster(this, "Cluster", {
      vpc,
      clusterName: `happybusride-${envName}-v2`,
    });

    const executionRole = new iam.Role(this, "ExecutionRole", {
      assumedBy: new iam.ServicePrincipal("ecs-tasks.amazonaws.com"),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName("service-role/AmazonECSTaskExecutionRolePolicy"),
      ],
    });
    ecrRepo.grantPull(executionRole);

    // App-level permissions — this is where S3/SES/etc. access goes, same
    // role as the IAM-role-on-compute pattern the app already assumed in
    // next.config.ts's AWS credentials comment, just an ECS task role
    // instead of an Amplify compute role.
    const taskRole = new iam.Role(this, "TaskRole", {
      assumedBy: new iam.ServicePrincipal("ecs-tasks.amazonaws.com"),
    });

    // DATABASE_URL starts as a placeholder (REPLACE_ME creds) — the
    // bastion step in infra/README.md creates the real per-env app DB
    // user and overwrites this secret's DATABASE_URL value by hand.
    // AUTH_SECRET is the one value CDK can generate safely on its own.
    const appSecrets = new secretsmanager.Secret(this, "AppSecrets", {
      secretName: `happybusride/${envName}/app-secrets`,
      generateSecretString: {
        secretStringTemplate: JSON.stringify({
          DATABASE_URL: `postgresql://REPLACE_ME:REPLACE_ME@${dbEndpoint}:5432/${dbName}?sslmode=require`,
          REDIS_URL: `redis://${redisEndpoint}:${redisPort}/${redisDbIndex}`,
        }),
        generateStringKey: "AUTH_SECRET",
        excludePunctuation: true,
      },
    });
    appSecrets.grantRead(taskRole);
    dbSecret.grantRead(taskRole); // master secret, for the bastion/admin step only — not used by the app itself

    const logGroup = new logs.LogGroup(this, "LogGroup", {
      logGroupName: `/ecs/happybusride-${envName}`,
      retention: logs.RetentionDays.TWO_WEEKS,
      // LogGroup's CDK default is RETAIN, which orphans the group on stack
      // deletion and then blocks recreation with "already exists" — fine
      // to lose these logs on a dev/staging teardown.
      removalPolicy: RemovalPolicy.DESTROY,
    });

    // Built explicitly (rather than letting the pattern auto-create one)
    // so it reuses `appSecurityGroup` instead of a fresh SG of its own —
    // the pattern's default behavior wires a new LB-owned SG's ingress
    // rule back into whichever SG the service uses, and since that SG
    // lives in the earlier-deployed NetworkStack, that auto-wiring creates
    // a cross-stack dependency cycle (Network -> Service -> Network).
    const alb = new elbv2.ApplicationLoadBalancer(this, "Alb", {
      vpc,
      internetFacing: true,
      securityGroup: appSecurityGroup,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
    });

    this.service = new ecsPatterns.ApplicationLoadBalancedFargateService(this, "Service", {
      cluster,
      serviceName: `happybusride-${envName}-v2`,
      // Smallest Fargate tier — low-traffic feature-check box, not a
      // load-bearing service.
      cpu: 256,
      memoryLimitMiB: 512,
      desiredCount: 1,
      loadBalancer: alb,
      certificate,
      protocol: elbv2.ApplicationProtocol.HTTPS,
      redirectHTTP: true,
      taskSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      // No NAT gateway in this VPC (by design, for cost) — tasks need a
      // public IP of their own to reach Secrets Manager/ECR over the
      // internet gateway, or secret retrieval hangs and times out.
      assignPublicIp: true,
      securityGroups: [appSecurityGroup],
      // Give a brand-new container real time to pass its first health
      // checks before the circuit breaker can count failures against it —
      // the default grace period is too short for a cold Next.js boot.
      healthCheckGracePeriod: Duration.seconds(120),
      // Disabling the circuit breaker's automatic rollback is deliberate:
      // for a FIRST deployment there is no previous stable revision to
      // roll back to, and letting a failure just leave the service at its
      // last (possibly unhealthy) state is far easier to diagnose and fix
      // than fighting CloudFormation's own rollback-of-a-first-deployment
      // path, which doesn't exist in this plain pattern.
      circuitBreaker: { rollback: false },
      taskImageOptions: {
        image: ecs.ContainerImage.fromEcrRepository(ecrRepo, imageTag),
        containerPort: 3000,
        executionRole,
        taskRole,
        environment: {
          AWS_REGION: this.region,
          AWS_BUCKET_NAME: "happybusride-s3",
          SES_FROM_EMAIL: "notification@happybusride.com",
          NODE_ENV: "production",
          // AUTH_TRUST_HOST=1 (set in next.config.ts) means NextAuth infers
          // its own URL from the request's Host header — no NEXTAUTH_URL
          // needed here, which conveniently sidesteps the circular
          // dependency of the service needing its own auto-generated URL.

          // MSG91 creds don't exist yet (see CLAUDE.md), so this bypasses the
          // real SMS send — see dispatchSMS() in src/lib/otp.ts. envName is
          // only ever "dev" | "staging" here; revisit this line when a prod
          // ServiceStack is added so it isn't carried over there.
          OTP_DEV_CODE: "123456",
        },
        secrets: {
          DATABASE_URL: ecs.Secret.fromSecretsManager(appSecrets, "DATABASE_URL"),
          REDIS_URL: ecs.Secret.fromSecretsManager(appSecrets, "REDIS_URL"),
          AUTH_SECRET: ecs.Secret.fromSecretsManager(appSecrets, "AUTH_SECRET"),
          // Used by the admin pricing-rule generators (src/app/api/admin/pricing/*/generate).
          // The JSON key must exist in this env's own app-secrets entry before
          // the task can start — see infra/README.md for how to add it.
          ANTHROPIC_API_KEY: ecs.Secret.fromSecretsManager(appSecrets, "ANTHROPIC_API_KEY"),
          // Server-side geocoding/distance calls (corporate routes, charter
          // distance, operator route distance) — separate from the
          // NEXT_PUBLIC_ key, which is a build-time-only concern handled in
          // the Dockerfile instead.
          GOOGLE_MAPS_API_KEY: ecs.Secret.fromSecretsManager(appSecrets, "GOOGLE_MAPS_API_KEY"),
        },
        logDriver: ecs.LogDrivers.awsLogs({ logGroup, streamPrefix: envName }),
      },
    });

    this.service.targetGroup.configureHealthCheck({
      path: "/api/health",
      healthyThresholdCount: 2,
      unhealthyThresholdCount: 5,
      interval: Duration.seconds(30),
      timeout: Duration.seconds(10),
    });

    this.service.service
      .autoScaleTaskCount({ minCapacity: 1, maxCapacity: 1 })
      .scaleOnCpuUtilization("CpuScaling", { targetUtilizationPercent: 70 });

    // One-off task definition the GitHub Actions workflow runs
    // `prisma migrate deploy` against, before deploying a new service
    // revision. CDK only owns this task definition's *shape* (roles, log
    // config, secrets) — the workflow stamps a fresh revision with the
    // just-built image tag via the AWS CLI each deploy (see deploy.yml)
    // rather than going through `cdk deploy`, since a single `cdk deploy`
    // of this stack updates the service's own task definition and kicks
    // off its rolling deployment in the same CloudFormation changeset —
    // there's no way to update just this resource and pause before that.
    const migrationTaskDefinition = new ecs.FargateTaskDefinition(this, "MigrationTaskDefinition", {
      family: `happybusride-${envName}-migrate`,
      cpu: 512,
      memoryLimitMiB: 1024,
      executionRole,
      taskRole,
    });
    migrationTaskDefinition.addContainer("migrate", {
      image: ecs.ContainerImage.fromEcrRepository(ecrRepo, imageTag),
      command: ["npx", "prisma", "migrate", "deploy"],
      environment: { NODE_ENV: "production" },
      secrets: {
        DATABASE_URL: ecs.Secret.fromSecretsManager(appSecrets, "DATABASE_URL"),
      },
      logging: ecs.LogDrivers.awsLogs({ logGroup, streamPrefix: `${envName}-migrate` }),
    });

    new CfnOutput(this, "ClusterName", { value: cluster.clusterName });
    new CfnOutput(this, "MigrationTaskFamily", { value: migrationTaskDefinition.family });
    new CfnOutput(this, "PublicSubnetIds", {
      value: vpc.publicSubnets.map((s) => s.subnetId).join(","),
    });
    new CfnOutput(this, "AppSecurityGroupId", { value: appSecurityGroup.securityGroupId });
  }
}
