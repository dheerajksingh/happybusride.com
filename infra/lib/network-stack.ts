import { Stack, StackProps } from "aws-cdk-lib";
import { Construct } from "constructs";
import * as ec2 from "aws-cdk-lib/aws-ec2";

/**
 * Shared network for dev + staging. One VPC, two subnet tiers:
 *  - PUBLIC: the ECS Fargate service and its ALB (both need to be
 *    internet-facing) and the SSM-only bastion used once to create the
 *    per-env logical databases.
 *  - PRIVATE_ISOLATED: RDS and ElastiCache — no route anywhere, not even
 *    via NAT. Neither of them ever needs to make an outbound call.
 * No NAT gateway: nothing in the isolated tier needs outbound internet,
 * and the app/bastion sit in the public tier already. Prod gets its own
 * separate instance of this stack later, not a shared one.
 */
export class NetworkStack extends Stack {
  public readonly vpc: ec2.Vpc;
  public readonly appSecurityGroup: ec2.SecurityGroup;
  public readonly bastionSecurityGroup: ec2.SecurityGroup;
  public readonly dataSecurityGroup: ec2.SecurityGroup;

  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props);

    this.vpc = new ec2.Vpc(this, "Vpc", {
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [
        { name: "public", subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 },
        { name: "data", subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: 24 },
      ],
    });

    this.appSecurityGroup = new ec2.SecurityGroup(this, "AppSecurityGroup", {
      vpc: this.vpc,
      description: "ECS Fargate tasks and the ALB (dev + staging)",
      allowAllOutbound: true,
    });
    // The ALB needs to reach the container on 3000 for health checks and
    // real traffic. The ALB shares this SG with the tasks (see
    // ServiceStack) but a security group never implicitly allows traffic
    // between its own members — an explicit ingress rule is still
    // required. Scoped to the VPC CIDR rather than 0.0.0.0/0, since only
    // the ALB (also inside this VPC) should ever reach this port directly.
    this.appSecurityGroup.addIngressRule(
      ec2.Peer.ipv4(this.vpc.vpcCidrBlock),
      ec2.Port.tcp(3000),
      "ALB health checks and traffic (within VPC)",
    );
    // The ALB reuses this same security group (see ServiceStack) rather
    // than getting its own auto-created one, specifically to avoid a CDK
    // cross-stack dependency cycle (the pattern construct otherwise wires
    // a new LB-owned SG's ingress back into whatever SG the service passed
    // in, and that SG lives in this earlier-deployed stack). So the public
    // listener port needs its own explicit rule here.
    this.appSecurityGroup.addIngressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(80), "Public HTTP to the ALB (redirects to HTTPS)");
    this.appSecurityGroup.addIngressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(443), "Public HTTPS to the ALB");

    this.bastionSecurityGroup = new ec2.SecurityGroup(this, "BastionSecurityGroup", {
      vpc: this.vpc,
      description: "SSM-only bastion for one-time DB and cache admin access, no inbound rules at all",
      allowAllOutbound: true,
    });

    this.dataSecurityGroup = new ec2.SecurityGroup(this, "DataSecurityGroup", {
      vpc: this.vpc,
      description: "RDS and ElastiCache, inbound only from the app and the bastion",
      allowAllOutbound: false,
    });
    this.dataSecurityGroup.addIngressRule(this.appSecurityGroup, ec2.Port.tcp(5432), "App to Postgres");
    this.dataSecurityGroup.addIngressRule(this.appSecurityGroup, ec2.Port.tcp(6379), "App to Redis");
    this.dataSecurityGroup.addIngressRule(this.bastionSecurityGroup, ec2.Port.tcp(5432), "Bastion to Postgres (one-time admin)");
    this.dataSecurityGroup.addIngressRule(this.bastionSecurityGroup, ec2.Port.tcp(6379), "Bastion to Redis (one-time admin)");
  }
}
