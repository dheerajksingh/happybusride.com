#!/usr/bin/env node
import { App } from "aws-cdk-lib";
import { NetworkStack } from "../lib/network-stack";
import { DataStack } from "../lib/data-stack";
import { CiCdStack } from "../lib/cicd-stack";
import { ServiceStack } from "../lib/service-stack";

const app = new App();

const env = {
  account: process.env.CDK_DEFAULT_ACCOUNT,
  region: process.env.CDK_DEFAULT_REGION ?? "ap-south-1",
};

const network = new NetworkStack(app, "HappyBusRide-Network", { env });

const data = new DataStack(app, "HappyBusRide-Data", {
  env,
  vpc: network.vpc,
  dataSecurityGroup: network.dataSecurityGroup,
  bastionSecurityGroup: network.bastionSecurityGroup,
});

const cicd = new CiCdStack(app, "HappyBusRide-CiCd", {
  env,
  githubRepo: "dheerajksingh/happybusride.com",
});

const imageTag = (app.node.tryGetContext("imageTag") as string) ?? "latest";

// Covers dev.happybusride.com + staging.happybusride.com. DNS-validated
// against Squarespace-hosted DNS (not Route53), so requested and validated
// out of band via the AWS CLI rather than CDK's DnsValidatedCertificate
// (which assumes a Route53-managed zone it can write validation records
// into directly).
const certificateArn = "arn:aws:acm:ap-south-1:287221761321:certificate/47955e81-6842-4419-9924-4facac8d9359";

new ServiceStack(app, "HappyBusRide-Service-dev", {
  env,
  envName: "dev",
  vpc: network.vpc,
  appSecurityGroup: network.appSecurityGroup,
  ecrRepo: cicd.ecrRepo,
  imageTag,
  dbSecret: data.dbSecret,
  dbEndpoint: data.dbInstance.dbInstanceEndpointAddress,
  dbName: "happybusride_dev",
  redisEndpoint: data.redisEndpoint,
  redisPort: data.redisPort,
  redisDbIndex: 0,
  certificateArn,
});

new ServiceStack(app, "HappyBusRide-Service-staging", {
  env,
  envName: "staging",
  vpc: network.vpc,
  appSecurityGroup: network.appSecurityGroup,
  ecrRepo: cicd.ecrRepo,
  imageTag,
  dbSecret: data.dbSecret,
  dbEndpoint: data.dbInstance.dbInstanceEndpointAddress,
  dbName: "happybusride_staging",
  redisEndpoint: data.redisEndpoint,
  redisPort: data.redisPort,
  redisDbIndex: 1,
  certificateArn,
});

// Prod intentionally not defined here yet — per the "save on idle cost"
// decision, prod gets its own fully separate NetworkStack/DataStack
// (no sharing with dev/staging) and its own ServiceStack, added and
// deployed only when actually needed, each reviewed manually rather than
// included in this app's default synth/deploy.
