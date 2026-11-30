import { Stack, StackProps } from "aws-cdk-lib";
import { Construct } from "constructs";
import * as ecr from "aws-cdk-lib/aws-ecr";
import * as iam from "aws-cdk-lib/aws-iam";

export interface CiCdStackProps extends StackProps {
  /** e.g. "dheerajksingh/happybusride.com" */
  githubRepo: string;
}

/**
 * One shared ECR repo (dev/staging images differentiated by tag, not by
 * repo — simpler to manage) and the GitHub Actions OIDC trust needed to
 * push to it and redeploy the ECS Fargate services. No long-lived AWS
 * access keys stored in GitHub — Actions exchanges a short-lived OIDC
 * token for this role on every run.
 *
 * Permissions here are intentionally a first pass, not finely scoped —
 * tighten after the first successful GitHub Actions-driven deploy
 * confirms what's actually used (CloudTrail on this role will show it).
 */
export class CiCdStack extends Stack {
  public readonly ecrRepo: ecr.Repository;
  public readonly deployRoleArn: string;

  constructor(scope: Construct, id: string, props: CiCdStackProps) {
    super(scope, id, props);

    this.ecrRepo = new ecr.Repository(this, "AppRepo", {
      repositoryName: "happybusride",
      imageScanOnPush: true,
      lifecycleRules: [{ maxImageCount: 30 }],
    });

    const oidcProvider = new iam.OpenIdConnectProvider(this, "GitHubOidc", {
      url: "https://token.actions.githubusercontent.com",
      clientIds: ["sts.amazonaws.com"],
    });

    const deployRole = new iam.Role(this, "GitHubActionsDeployRole", {
      roleName: "happybusride-github-actions-deploy",
      assumedBy: new iam.FederatedPrincipal(
        oidcProvider.openIdConnectProviderArn,
        {
          StringEquals: { "token.actions.githubusercontent.com:aud": "sts.amazonaws.com" },
          // deploy.yml sets `environment: dev`/`staging` at the job level,
          // which changes GitHub's OIDC "sub" claim from the usual
          // ref-based form (repo:OWNER/REPO:ref:refs/heads/BRANCH) to an
          // environment-based one (repo:OWNER/REPO:environment:NAME) —
          // trusting only the ref-based form here caused every real deploy
          // to fail with "Not authorized to perform sts:AssumeRoleWithWebIdentity"
          // even with a correct AWS_ACCOUNT_ID.
          StringLike: {
            "token.actions.githubusercontent.com:sub": [
              `repo:${props.githubRepo}:environment:dev`,
              `repo:${props.githubRepo}:environment:staging`,
            ],
          },
        },
        "sts:AssumeRoleWithWebIdentity",
      ),
    });

    this.ecrRepo.grantPullPush(deployRole);

    // Before touching CloudFormation at all, the CDK CLI checks the
    // bootstrap stack's version via this SSM parameter using whatever
    // credentials it's currently running as (i.e. this role itself, not
    // anything it later assumes) — without this, every deploy fails at
    // "BootstrapVersionSsmConfirmationFailed" before getting anywhere.
    deployRole.addToPolicy(
      new iam.PolicyStatement({
        sid: "CdkBootstrapVersionCheck",
        actions: ["ssm:GetParameter"],
        resources: [`arn:aws:ssm:${this.region}:${this.account}:parameter/cdk-bootstrap/*`],
      }),
    );
    // The CDK CLI's default synthesizer does the actual deploy work by
    // assuming these bootstrap-created roles (deploy-role to run
    // CloudFormation, file-publishing-role to upload the synthesized
    // template to the bootstrap bucket, lookup-role for context lookups
    // like availability zones) rather than acting with this role's own
    // permissions directly — so this role mostly just needs to be allowed
    // to assume them.
    deployRole.addToPolicy(
      new iam.PolicyStatement({
        sid: "AssumeCdkBootstrapRoles",
        actions: ["sts:AssumeRole"],
        resources: [
          `arn:aws:iam::${this.account}:role/cdk-hnb659fds-deploy-role-${this.account}-${this.region}`,
          `arn:aws:iam::${this.account}:role/cdk-hnb659fds-file-publishing-role-${this.account}-${this.region}`,
          `arn:aws:iam::${this.account}:role/cdk-hnb659fds-lookup-role-${this.account}-${this.region}`,
        ],
      }),
    );
    deployRole.addToPolicy(
      new iam.PolicyStatement({
        sid: "CdkDeployServiceStacks",
        actions: [
          "cloudformation:*",
          "ecs:*",
          "elasticloadbalancing:*",
          "application-autoscaling:*",
          "logs:*",
          "ec2:Describe*",
          "s3:GetObject", // cdk's bootstrap bucket, for the asset/template upload
        ],
        resources: ["*"],
      }),
    );
    deployRole.addToPolicy(
      new iam.PolicyStatement({
        sid: "PassRolesToEcs",
        actions: ["iam:PassRole"],
        resources: ["*"],
        conditions: {
          StringEquals: {
            "iam:PassedToService": ["ecs-tasks.amazonaws.com", "ecs.amazonaws.com"],
          },
        },
      }),
    );

    this.deployRoleArn = deployRole.roleArn;
  }
}
