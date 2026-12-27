import * as cdk from 'aws-cdk-lib';
import type * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as actions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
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
import { BACKUP_LIMITS } from '../src/limits.js';
import { backupDomain, backupParam, coreParam, physicalName, type Stage } from './contract.js';

export interface BackupStackProps extends cdk.StackProps {
    stage: Stage;
    /** Directory holding the bundled index.js (see infra/bundle.ts). */
    codeDir: string;
    /** Staff approve each clinic unless this is true (-c autoApprove=true). */
    autoApprove: boolean;
    /** `free` turns plan enforcement on (#403); otherwise every clinic keeps the limits from before plans. */
    planDefault?: string;
    /** With both, the API is on backup.<zone>; without, on CloudFront's own name. */
    zoneName?: string;
    certificate?: acm.ICertificate;
    /** The Free flat-rate plan needs its web ACL attached at all times. */
    webAclArn?: string;
}

/** Stored copies above this raise an alert: the free tier is growing, or abused. */
export const STORAGE_ALARM_GB = 100;

/**
 * The private backup stack: a versioned bucket of encrypted backups, the API
 * that hands out short-lived upload and download links, and its table. Nothing
 * here can read a backup or delete one.
 */
export class BackupStack extends cdk.Stack {
    readonly bucket: s3.Bucket;
    readonly table: dynamodb.Table;
    readonly distributionArn: string;

    constructor(scope: Construct, id: string, props: BackupStackProps) {
        super(scope, id, props);
        const { stage } = props;
        const core = (name: Parameters<typeof coreParam>[1]) => ssm.StringParameter.valueForStringParameter(this, coreParam(stage, name));
        const codeBucket = s3.Bucket.fromBucketName(this, 'CodeBucket', core('code-bucket-name'));

        this.bucket = new s3.Bucket(this, 'Copies', {
            bucketName: physicalName(stage, `backup-copies-${this.account}`),
            blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
            encryption: s3.BucketEncryption.S3_MANAGED,
            enforceSSL: true,
            versioned: true,
            removalPolicy: cdk.RemovalPolicy.RETAIN,
            // A newer upload makes the older one a previous version. Previous
            // versions go after 30 days; the newest is never expired.
            lifecycleRules: [{
                noncurrentVersionExpiration: cdk.Duration.days(BACKUP_LIMITS.keepDays),
                abortIncompleteMultipartUploadAfter: cdk.Duration.days(1)
            }]
        });

        this.table = new dynamodb.Table(this, 'Clinics', {
            tableName: physicalName(stage, 'backup-clinics'),
            partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
            billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
            timeToLiveAttribute: 'ttl',
            pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
            removalPolicy: cdk.RemovalPolicy.RETAIN
        });

        const accountsTableName = core('accounts-table-name');
        const functionName = physicalName(stage, 'backup-api', `nalamdesk-backup-api-${stage}`);
        const role = new iam.Role(this, 'ApiRole', {
            roleName: physicalName(stage, 'backup-api-role'),
            assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
            description: 'NalamDesk backup API Web Function'
        });
        // Lambda writes each Region's logs to a ".local" companion first, then
        // copies them into the group: both need to exist and be writable.
        const logGroups = ['', '.local'].map((suffix, index) => {
            const group = new logs.LogGroup(this, index === 0 ? 'ApiLogs' : 'ApiLocalLogs', {
                logGroupName: `/aws/lambda/web/${functionName}${suffix}`,
                retention: logs.RetentionDays.ONE_MONTH,
                removalPolicy: cdk.RemovalPolicy.DESTROY
            });
            group.grantWrite(role);
            return group;
        });
        role.addToPolicy(new iam.PolicyStatement({
            actions: ['dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem', 'dynamodb:Scan'],
            resources: [this.table.tableArn]
        }));
        // Cloud plans (#403): the API only reads a clinic's account.
        role.addToPolicy(new iam.PolicyStatement({
            actions: ['dynamodb:GetItem'],
            resources: [this.formatArn({ service: 'dynamodb', resource: 'table', resourceName: accountsTableName })]
        }));
        // Start and finish an upload, check what arrived, read a copy. No delete.
        role.addToPolicy(new iam.PolicyStatement({
            actions: ['s3:PutObject', 's3:ListMultipartUploadParts', 's3:GetObject', 's3:GetObjectVersion'],
            resources: [this.bucket.arnForObjects('clinics/*')]
        }));
        role.addToPolicy(new iam.PolicyStatement({
            actions: ['s3:ListBucketVersions'],
            resources: [this.bucket.bucketArn],
            conditions: { StringLike: { 's3:prefix': 'clinics/*' } }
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
            description: 'NalamDesk backup API',
            buildConfig: {
                codeConfig: { s3Object: { bucket: codeBucket.bucketName, key: cdk.Fn.select(0, code.objectKeys), versionId: cdk.Fn.select(0, code.objectVersionIds) } },
                runtimeConfig: { runtime: 'nodejs24.x' }
            },
            serviceConfig: {
                executionRoleArn: role.roleArn,
                timeoutSeconds: 15,
                environmentVariables: {
                    NODE_ENV: 'production',
                    BACKUP_TABLE: this.table.tableName,
                    BACKUP_BUCKET: this.bucket.bucketName,
                    BACKUP_AUTO_APPROVE: String(props.autoApprove),
                    ACCOUNTS_TABLE: accountsTableName,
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
        // Replaces anything the client sent; sign-up limits use it.
        const viewerIp = new cloudfront.Function(this, 'ViewerIp', {
            functionName: `${functionName}-viewer-ip`,
            runtime: cloudfront.FunctionRuntime.JS_2_0,
            code: cloudfront.FunctionCode.fromInline([
                'function handler(event) {',
                "  event.request.headers['x-nd-viewer-ip'] = { value: event.viewer.ip };",
                '  return event.request;',
                '}'
            ].join('\n'))
        });
        const domain = props.zoneName && props.certificate ? backupDomain(stage, props.zoneName) : undefined;
        const distribution = new cloudfront.Distribution(this, 'Distribution', {
            comment: `NalamDesk private backup (${stage})`,
            ...(domain ? { domainNames: [domain], certificate: props.certificate, minimumProtocolVersion: cloudfront.SecurityPolicyProtocol.TLS_V1_2_2021 } : {}),
            httpVersion: cloudfront.HttpVersion.HTTP2_AND_3,
            // Flat-rate plans accept no price class.
            ...(props.webAclArn ? { webAclId: props.webAclArn, priceClass: cloudfront.PriceClass.PRICE_CLASS_ALL } : {}),
            defaultBehavior: {
                origin: new origins.HttpOrigin(endpoint.attrDomainName, { protocolPolicy: cloudfront.OriginProtocolPolicy.HTTPS_ONLY }),
                viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.HTTPS_ONLY,
                allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
                cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
                originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
                functionAssociations: [{ function: viewerIp, eventType: cloudfront.FunctionEventType.VIEWER_REQUEST }]
            }
        });
        this.distributionArn = distribution.distributionArn;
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

        // S3 reports stored bytes once a day.
        new cloudwatch.Alarm(this, 'StorageAlarm', {
            alarmName: physicalName(stage, 'backup-storage', `nalamdesk-${stage}-backup-storage`),
            alarmDescription: `Clinic backups in S3 passed ${STORAGE_ALARM_GB} GB.`,
            metric: new cloudwatch.Metric({
                namespace: 'AWS/S3', metricName: 'BucketSizeBytes',
                dimensionsMap: { BucketName: this.bucket.bucketName, StorageType: 'StandardStorage' },
                statistic: 'Maximum', period: cdk.Duration.days(1)
            }),
            threshold: STORAGE_ALARM_GB * 1024 ** 3,
            evaluationPeriods: 1,
            comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
            treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING
        }).addAlarmAction(new actions.SnsAction(sns.Topic.fromTopicArn(this, 'OpsAlerts', this.formatArn({ service: 'sns', resource: physicalName(stage, 'core-alerts', `nalamdesk-${stage}-alerts`) }))));

        const url = `https://${domain ?? distribution.distributionDomainName}`;
        const publish = (name: Parameters<typeof backupParam>[1], value: string, id: string) =>
            new ssm.StringParameter(this, id, { parameterName: backupParam(stage, name), stringValue: value });
        publish('table-name', this.table.tableName, 'TableParam');
        publish('bucket-name', this.bucket.bucketName, 'BucketParam');
        publish('url', url, 'UrlParam');
        new cdk.CfnOutput(this, 'BackupUrl', { value: url, description: 'Set the repository variable NALAMDESK_BACKUP_API_URL to this' });
    }
}
