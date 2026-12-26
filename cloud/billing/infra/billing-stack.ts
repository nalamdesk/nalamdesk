import * as cdk from 'aws-cdk-lib';
import type * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as actions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as targets from 'aws-cdk-lib/aws-route53-targets';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3deploy from 'aws-cdk-lib/aws-s3-deployment';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';
import { backupTableParam, billingDomain, billingParam, coreParam, physicalName, type Stage } from './contract.js';

export interface BillingStackProps extends cdk.StackProps {
    stage: Stage;
    /** Directory holding the bundled index.js (see infra/bundle.ts). */
    codeDir: string;
    /** `free` once plans are enforced (#403); shown to the clinic. */
    planDefault?: string;
    /** With both, the API is on billing.<zone>; without, on CloudFront's own name. */
    zoneName?: string;
    certificate?: acm.ICertificate;
}

/**
 * The billing API: a signed request from a clinic's computer makes a Razorpay
 * payment link, and Razorpay's signed webhook turns the payment into a plan.
 * It holds no data of its own: orders sit in Core's accounts table beside the
 * plans they buy. Its Razorpay keys are SecureStrings made by hand, so
 * without them it answers that billing is not set up.
 */
export class BillingStack extends cdk.Stack {
    constructor(scope: Construct, id: string, props: BillingStackProps) {
        super(scope, id, props);
        const { stage } = props;
        const read = (name: string) => ssm.StringParameter.valueForStringParameter(this, name);
        const core = (name: Parameters<typeof coreParam>[1]) => read(coreParam(stage, name));
        const codeBucket = s3.Bucket.fromBucketName(this, 'CodeBucket', core('code-bucket-name'));
        const accountsTable = core('accounts-table-name');
        const devicesTable = core('devices-table-name');
        const noncesTable = core('nonces-table-name');
        const backupTable = read(backupTableParam(stage));
        const tableArn = (resourceName: string) => this.formatArn({ service: 'dynamodb', resource: 'table', resourceName });

        const functionName = physicalName(stage, 'billing-api', `nalamdesk-billing-api-${stage}`);
        const role = new iam.Role(this, 'ApiRole', {
            roleName: physicalName(stage, 'billing-api-role'),
            assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
            description: 'NalamDesk billing API Web Function'
        });
        // Lambda writes each Region's logs to a ".local" companion first, then
        // copies them into the group: both need to exist and be writable.
        const logGroups = ['', '.local'].map((suffix, index) => {
            const group = new logs.LogGroup(this, index === 0 ? 'ApiLogs' : 'ApiLocalLogs', {
                logGroupName: `/aws/lambda/web/${functionName}${suffix}`,
                retention: logs.RetentionDays.THREE_MONTHS,
                removalPolicy: cdk.RemovalPolicy.DESTROY
            });
            group.grantWrite(role);
            return group;
        });
        // Orders and plans. Nothing here can delete or scan.
        role.addToPolicy(new iam.PolicyStatement({
            actions: ['dynamodb:GetItem', 'dynamodb:PutItem'],
            resources: [tableArn(accountsTable)]
        }));
        // Who is asking: the clinic's backup folder, or its paired device.
        role.addToPolicy(new iam.PolicyStatement({
            actions: ['dynamodb:GetItem'],
            resources: [tableArn(backupTable), tableArn(devicesTable)]
        }));
        role.addToPolicy(new iam.PolicyStatement({ actions: ['dynamodb:PutItem'], resources: [tableArn(noncesTable)] }));
        const secrets = ['razorpay-key-id', 'razorpay-key-secret', 'razorpay-webhook-secret'] as const;
        role.addToPolicy(new iam.PolicyStatement({
            actions: ['ssm:GetParameters'],
            resources: secrets.map((name) => this.formatArn({ service: 'ssm', resource: 'parameter', resourceName: billingParam(stage, name).slice(1) }))
        }));
        // SecureString with the AWS managed aws/ssm key, only through SSM.
        role.addToPolicy(new iam.PolicyStatement({
            actions: ['kms:Decrypt'],
            resources: [this.formatArn({ service: 'kms', resource: 'key', resourceName: '*' })],
            conditions: { StringEquals: { 'kms:ViaService': `ssm.${this.region}.amazonaws.com` } }
        }));

        const code = new s3deploy.BucketDeployment(this, 'ApiCode', {
            sources: [s3deploy.Source.asset(props.codeDir)],
            destinationBucket: codeBucket,
            extract: false,
            prune: false,
            retainOnDelete: true
        });
        const fn = new lambda.CfnWebFunction(this, 'Api', { functionName });
        const revision = new lambda.CfnWebFunctionRevision(this, 'ApiRevision', {
            functionName,
            description: 'NalamDesk billing API',
            buildConfig: {
                codeConfig: { s3Object: { bucket: codeBucket.bucketName, key: cdk.Fn.select(0, code.objectKeys), versionId: cdk.Fn.select(0, code.objectVersionIds) } },
                runtimeConfig: { runtime: 'nodejs24.x' }
            },
            serviceConfig: {
                executionRoleArn: role.roleArn,
                timeoutSeconds: 30,
                environmentVariables: {
                    NODE_ENV: 'production',
                    STAGE: stage,
                    ACCOUNTS_TABLE: accountsTable,
                    BACKUP_TABLE: backupTable,
                    DEVICES_TABLE: devicesTable,
                    NONCES_TABLE: noncesTable,
                    PLAN_DEFAULT: props.planDefault === 'free' ? 'free' : 'legacy'
                },
                telemetryConfig: { loggingConfig: { logGroup: logGroups[0]!.logGroupName, applicationLogLevel: 'INFO', systemLogLevel: 'WARN' } }
            }
        });
        revision.node.addDependency(fn);
        revision.node.addDependency(code, role);
        const endpoint = new lambda.CfnWebFunctionEndpoint(this, 'ApiEndpoint', {
            functionName,
            endpointName: 'public',
            endpointType: 'HomeRegion',
            authType: 'IamAuth',
            revisionWeights: [{ revisionId: revision.attrRevisionId, weight: 100 }],
            scalingConfig: { maxEnvironments: 2 },
            // Lambda takes only steps of 100 here.
            throttleConfig: { rateLimit: 100 }
        });
        endpoint.node.addDependency(fn);

        const oac = new cloudfront.CfnOriginAccessControl(this, 'ApiOac', {
            originAccessControlConfig: {
                name: `${functionName}-oac`,
                originAccessControlOriginType: 'lambda',
                signingBehavior: 'always-amz-auth',
                signingProtocol: 'sigv4'
            }
        });
        const domain = props.zoneName && props.certificate ? billingDomain(stage, props.zoneName) : undefined;
        const distribution = new cloudfront.Distribution(this, 'Distribution', {
            comment: `NalamDesk billing (${stage})`,
            ...(domain ? { domainNames: [domain], certificate: props.certificate, minimumProtocolVersion: cloudfront.SecurityPolicyProtocol.TLS_V1_2_2021 } : {}),
            httpVersion: cloudfront.HttpVersion.HTTP2_AND_3,
            defaultBehavior: {
                origin: new origins.HttpOrigin(endpoint.attrDomainName, { protocolPolicy: cloudfront.OriginProtocolPolicy.HTTPS_ONLY }),
                viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.HTTPS_ONLY,
                allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
                cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
                originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER
            }
        });
        (distribution.node.defaultChild as cloudfront.CfnDistribution).addPropertyOverride('DistributionConfig.Origins.0.OriginAccessControlId', oac.attrId);
        new lambda.CfnResourcePolicy(this, 'ApiInvokePolicy', {
            resourceArn: fn.attrFunctionArn,
            policyDocument: {
                Version: '2012-10-17',
                Statement: [{
                    Sid: 'CloudFrontOnly',
                    Effect: 'Allow',
                    Principal: { Service: 'cloudfront.amazonaws.com' },
                    Action: 'lambda:InvokeWebFunctionEndpoint',
                    Resource: `${fn.attrFunctionArn}/endpoint/${endpoint.endpointName}`,
                    Condition: { ArnLike: { 'aws:SourceArn': distribution.distributionArn } }
                }]
            }
        }).node.addDependency(endpoint);

        if (domain) {
            const zone = route53.HostedZone.fromHostedZoneAttributes(this, 'Zone', { hostedZoneId: core('hosted-zone-id'), zoneName: props.zoneName! });
            const target = route53.RecordTarget.fromAlias(new targets.CloudFrontTarget(distribution));
            new route53.ARecord(this, 'ApiA', { zone, recordName: domain, target });
            new route53.AaaaRecord(this, 'ApiAaaa', { zone, recordName: domain, target });
        }

        // Money taken without a plan to show for it needs a person.
        const review = new logs.MetricFilter(this, 'ReviewFilter', {
            logGroup: logGroups[0]!,
            filterPattern: logs.FilterPattern.stringValue('$.code', '=', 'needs_review'),
            metricNamespace: 'NalamDesk/Billing',
            metricName: `NeedsReview-${stage}`,
            metricValue: '1'
        });
        new cloudwatch.Alarm(this, 'ReviewAlarm', {
            alarmName: physicalName(stage, 'billing-review', `nalamdesk-${stage}-billing-review`),
            alarmDescription: 'A payment or refund needs staff: see the billing API log (cloud/billing/README.md).',
            metric: review.metric({ statistic: 'Sum', period: cdk.Duration.minutes(5) }),
            threshold: 0,
            evaluationPeriods: 1,
            comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
            treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING
        }).addAlarmAction(new actions.SnsAction(sns.Topic.fromTopicArn(this, 'OpsAlerts', this.formatArn({ service: 'sns', resource: physicalName(stage, 'core-alerts', `nalamdesk-${stage}-alerts`) }))));

        const url = `https://${domain ?? distribution.distributionDomainName}`;
        new ssm.StringParameter(this, 'UrlParam', { parameterName: billingParam(stage, 'url'), stringValue: url });
        new cdk.CfnOutput(this, 'BillingUrl', { value: url, description: 'Set the repository variable NALAMDESK_BILLING_API_URL to this' });
    }
}
