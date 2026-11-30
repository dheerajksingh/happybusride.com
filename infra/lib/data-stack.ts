import { Stack, StackProps, RemovalPolicy, Duration } from "aws-cdk-lib";
import { Construct } from "constructs";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import * as rds from "aws-cdk-lib/aws-rds";
import * as elasticache from "aws-cdk-lib/aws-elasticache";
import * as iam from "aws-cdk-lib/aws-iam";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";

export interface DataStackProps extends StackProps {
  vpc: ec2.Vpc;
  dataSecurityGroup: ec2.SecurityGroup;
  bastionSecurityGroup: ec2.SecurityGroup;
}

/**
 * One shared RDS instance and one shared ElastiCache node for dev + staging
 * — matches the project's existing "one instance, N logical databases"
 * pattern (see CLAUDE.md) rather than paying for two of each. Isolation
 * between dev and staging is by credential/logical-db, not network:
 *  - Postgres: one instance, `happybusride_dev` created at provision time.
 *    `happybusride_staging` + both per-env app users are created once,
 *    by hand, via the bastion below (see infra/README.md) — CDK has no
 *    clean way to run arbitrary SQL against a DB with no public endpoint
 *    without a VPC-attached custom-resource Lambda, which is overkill for
 *    a one-time setup step.
 *  - Redis: one node, dev and staging use different numbered logical DBs
 *    (REDIS_URL's path segment, e.g. `redis://host:6379/0` vs `/1`) —
 *    ioredis parses this natively, zero app code changes needed.
 *
 * Prod gets its own separate instance of this stack later, not this one.
 */
export class DataStack extends Stack {
  public readonly dbInstance: rds.DatabaseInstance;
  public readonly dbSecret: secretsmanager.ISecret;
  public readonly redisEndpoint: string;
  public readonly redisPort: string;

  constructor(scope: Construct, id: string, props: DataStackProps) {
    super(scope, id, props);

    const { vpc, dataSecurityGroup, bastionSecurityGroup } = props;

    this.dbInstance = new rds.DatabaseInstance(this, "Postgres", {
      engine: rds.DatabaseInstanceEngine.postgres({ version: rds.PostgresEngineVersion.VER_16 }),
      instanceType: ec2.InstanceType.of(ec2.InstanceClass.T4G, ec2.InstanceSize.MICRO),
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      securityGroups: [dataSecurityGroup],
      credentials: rds.Credentials.fromGeneratedSecret("happybusride_admin"),
      databaseName: "happybusride_dev",
      multiAz: false,
      publiclyAccessible: false,
      storageEncrypted: true,
      allocatedStorage: 20,
      maxAllocatedStorage: 50,
      backupRetention: Duration.days(7),
      deleteAutomatedBackups: true,
      removalPolicy: RemovalPolicy.SNAPSHOT,
      parameters: {
        // Reject any connection that doesn't negotiate TLS — the baseline
        // hardening discussed for this environment, cheap to set even
        // though the instance has no public endpoint at all.
        "rds.force_ssl": "1",
      },
    });

    const subnetGroup = new elasticache.CfnSubnetGroup(this, "RedisSubnetGroup", {
      description: "Isolated subnets for the shared dev/staging Redis node",
      subnetIds: vpc.selectSubnets({ subnetType: ec2.SubnetType.PRIVATE_ISOLATED }).subnetIds,
    });

    const redis = new elasticache.CfnCacheCluster(this, "Redis", {
      engine: "redis",
      cacheNodeType: "cache.t4g.micro",
      numCacheNodes: 1,
      vpcSecurityGroupIds: [dataSecurityGroup.securityGroupId],
      cacheSubnetGroupName: subnetGroup.ref,
    });
    redis.addResourceDependency(subnetGroup);

    this.redisEndpoint = redis.attrRedisEndpointAddress;
    this.redisPort = redis.attrRedisEndpointPort;
    this.dbSecret = this.dbInstance.secret!;

    // SSM-only bastion for the one-time job of creating the staging
    // database + per-env app users (see infra/README.md). No SSH key, no
    // public IP needed for inbound (nothing is listening inbound at all —
    // Session Manager connections are outbound-initiated), in the public
    // subnet purely so it has a route out to the SSM service endpoints.
    const bastionRole = new iam.Role(this, "BastionRole", {
      assumedBy: new iam.ServicePrincipal("ec2.amazonaws.com"),
      managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName("AmazonSSMManagedInstanceCore")],
    });
    this.dbSecret.grantRead(bastionRole);

    new ec2.Instance(this, "Bastion", {
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      instanceType: ec2.InstanceType.of(ec2.InstanceClass.T4G, ec2.InstanceSize.MICRO),
      machineImage: ec2.MachineImage.latestAmazonLinux2023({ cpuType: ec2.AmazonLinuxCpuType.ARM_64 }),
      securityGroup: bastionSecurityGroup,
      role: bastionRole,
    });
  }
}
