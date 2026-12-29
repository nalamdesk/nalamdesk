import { CfnOutput, Duration, Fn, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import { Certificate } from 'aws-cdk-lib/aws-certificatemanager';
import {
    AllowedMethods, CachePolicy, CfnOriginAccessControl, Distribution, FunctionCode, FunctionEventType, FunctionRuntime, HttpVersion,
    Function as CloudFrontFunction,
    OriginProtocolPolicy, OriginRequestPolicy, PriceClass, SecurityPolicyProtocol, ViewerProtocolPolicy
} from 'aws-cdk-lib/aws-cloudfront';
import { HttpOrigin } from 'aws-cdk-lib/aws-cloudfront-origins';
import { Effect, PolicyStatement, Role, ServicePrincipal } from 'aws-cdk-lib/aws-iam';
import { CfnResourcePolicy, CfnWebFunction, CfnWebFunctionEndpoint, CfnWebFunctionRevision } from 'aws-cdk-lib/aws-lambda';
import { Alarm, ComparisonOperator, TreatMissingData } from 'aws-cdk-lib/aws-cloudwatch';
import { SnsAction } from 'aws-cdk-lib/aws-cloudwatch-actions';
import { FilterPattern, LogGroup, MetricFilter, RetentionDays } from 'aws-cdk-lib/aws-logs';
import { AaaaRecord, ARecord, HostedZone, RecordTarget } from 'aws-cdk-lib/aws-route53';
import { CloudFrontTarget } from 'aws-cdk-lib/aws-route53-targets';
import { Bucket } from 'aws-cdk-lib/aws-s3';
import { BucketDeployment, Source } from 'aws-cdk-lib/aws-s3-deployment';
import { Topic } from 'aws-cdk-lib/aws-sns';
import { StringParameter } from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';
import { coreParam, physicalName, relayParam, stageDomain, type Stage } from './contract.js';

export interface RelayStackProps extends StackProps {
    stage: Stage;
    zoneName: string;
    /** Directory holding the bundled index.js (see infra/bundle.ts). */
    codeDir: string;
    /** Expected `iss` on gateway callback JWTs, once NHA confirms it (#152). */
    gatewayIssuer?: string;
    /** `free` turns plan enforcement on (#403); otherwise every clinic keeps the limits from before plans. */
    planDefault?: string;
    /** Addresses of the hosted app whose pages call the relay, comma-separated. */
    webOrigins?: string;
}

export const RELAY_LIMITS = {
    // ABDM does not resend a dropped callback, so the relay gets two
    // environments where the booking API gets one.
    maxEnvironments: 2,
    // Requests each environment serves at once. The sandbox is held to 1,
    // so at most 2 requests are in flight in all; more wait in Lambda's
    // queue. This keeps a runaway or abusive caller from running up cost
    // while only we test against it. Production keeps the default of 64.
    maxConcurrencyPerEnvironment: { sandbox: 1, production: 64 } satisfies Record<Stage, number>,
    timeoutSeconds: 30,
    rateLimitPerSecond: 100,
    /** 429s in five minutes that page ops (cloud/core's alerts topic). */
    rateLimitedAlarmPer5Min: 20
};

/**
 * The ABDM relay (#159) in ap-south-1: a Lambda Web Function running the
 * Hono app, an IamAuth endpoint only CloudFront can call, CloudFront on the
 * bridge domain, metadata-only logs kept 30 days, and read access to the
 * vendor credentials in Parameter Store and to the Core device registry.
 * It also writes the 48-hour mailbox, rings the IoT doorbell and issues
 * each paired desktop its IoT certificate (#155).
 * Shared resources come from the Core stack through Parameter Store.
 */
export class RelayStack extends Stack {
    constructor(scope: Construct, id: string, props: RelayStackProps) {
        super(scope, id, props);
        const { stage } = props;
        const core = (name: Parameters<typeof coreParam>[1]) =>
            StringParameter.valueForStringParameter(this, coreParam(stage, name));

        const functionName = physicalName(stage, 'relay-api', `nalamdesk-abdm-relay-${stage}`);
        const bridgeDomain = stageDomain(stage, 'abdm', props.zoneName);
        const devicesTableName = core('devices-table-name');
        const noncesTableName = core('nonces-table-name');
        const pairingTableName = core('pairing-table-name');
        const clinicIdsTableName = core('clinic-ids-table-name');
        const accountsTableName = core('accounts-table-name');
        const codeBucket = Bucket.fromBucketName(this, 'CodeBucket', core('code-bucket-name'));
        const mailboxTableName = core('mailbox-table-name');
        const mailboxBucket = Bucket.fromBucketName(this, 'MailboxBucket', core('mailbox-bucket-name'));
        const iotPolicyName = core('iot-policy-name');
        const doorbellTopicPrefix = core('doorbell-topic-prefix');

        const logGroup = new LogGroup(this, 'Logs', {
            logGroupName: `/aws/lambda/web/${functionName}`,
            retention: RetentionDays.ONE_MONTH,
            removalPolicy: RemovalPolicy.DESTROY
        });

        // Refused desktop calls (per-device rate or daily clinic quota) are
        // counted from the request log and page the Core alerts topic, so a
        // runaway or leaked desktop is seen before ABDM throttles us.
        const rateLimited = new MetricFilter(this, 'RateLimitedFilter', {
            logGroup,
            filterPattern: FilterPattern.numberValue('$.status', '=', 429),
            metricNamespace: 'NalamDesk/Relay',
            metricName: `RateLimited-${stage}`,
            metricValue: '1'
        });
        new Alarm(this, 'RateLimitedAlarm', {
            alarmName: physicalName(stage, 'relay-rate-limited', `nalamdesk-${stage}-relay-rate-limited`),
            alarmDescription: 'Desktop calls refused with 429 (per-device rate or daily clinic ABDM quota): a broken or leaked desktop, or abuse.',
            metric: rateLimited.metric({ statistic: 'Sum', period: Duration.minutes(5) }),
            threshold: RELAY_LIMITS.rateLimitedAlarmPer5Min,
            evaluationPeriods: 1,
            comparisonOperator: ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
            treatMissingData: TreatMissingData.NOT_BREACHING
        }).addAlarmAction(new SnsAction(Topic.fromTopicArn(this, 'OpsAlerts',
            this.formatArn({ service: 'sns', resource: physicalName(stage, 'core-alerts', `nalamdesk-${stage}-alerts`) }))));

        const role = new Role(this, 'ExecutionRole', {
            roleName: physicalName(stage, 'relay-api-role'),
            assumedBy: new ServicePrincipal('lambda.amazonaws.com'),
            description: 'ABDM relay Web Function'
        });
        logGroup.grantWrite(role);
        // Lambda writes each Region's logs to a ".local" companion first and
        // only then centralizes them into the group above. Without its own
        // group and write access, every log line is lost (both groups stayed
        // empty in the sandbox).
        const localLogGroup = new LogGroup(this, 'LocalLogs', {
            logGroupName: `/aws/lambda/web/${functionName}.local`,
            retention: RetentionDays.ONE_MONTH,
            removalPolicy: RemovalPolicy.DESTROY
        });
        localLogGroup.grantWrite(role);
        role.addToPolicy(new PolicyStatement({
            actions: ['ssm:GetParameters'],
            resources: (['abdm-client-id', 'abdm-client-secret', 'pairing-pepper'] as const).map((name) =>
                this.formatArn({ service: 'ssm', resource: 'parameter', resourceName: relayParam(stage, name).slice(1) }))
        }));
        // What wakes staff phones is signed with a key the relay makes once and never replaces.
        if (props.webOrigins) {
            role.addToPolicy(new PolicyStatement({
                actions: ['ssm:GetParameter', 'ssm:PutParameter'],
                resources: [this.formatArn({ service: 'ssm', resource: 'parameter', resourceName: relayParam(stage, 'wake-key').slice(1) })]
            }));
        }
        // SecureString with the AWS managed aws/ssm key, only through SSM.
        role.addToPolicy(new PolicyStatement({
            actions: ['kms:Decrypt', ...(props.webOrigins ? ['kms:Encrypt'] : [])],
            resources: [this.formatArn({ service: 'kms', resource: 'key', resourceName: '*' })],
            conditions: { StringEquals: { 'kms:ViaService': `ssm.${this.region}.amazonaws.com` } }
        }));
        const devicesTableArn = this.formatArn({ service: 'dynamodb', resource: 'table', resourceName: devicesTableName });
        role.addToPolicy(new PolicyStatement({
            actions: ['dynamodb:Query'],
            resources: [`${devicesTableArn}/index/byHipId`, `${devicesTableArn}/index/byDataPushToken`]
        }));
        const tableArn = (name: string) => this.formatArn({ service: 'dynamodb', resource: 'table', resourceName: name });
        // Signed desktop requests read devices by ID and record nonces;
        // pairing creates and revokes devices, rotates keys and counts
        // pairing requests per IP in the nonces table (#154); device rows
        // also record each device's IoT certificates (#155).
        role.addToPolicy(new PolicyStatement({
            // Scan: the ops console lists every clinic's computers.
            actions: ['dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem', 'dynamodb:Scan'],
            resources: [devicesTableArn]
        }));
        role.addToPolicy(new PolicyStatement({ actions: ['dynamodb:Query'], resources: [`${devicesTableArn}/index/byHipId`] }));
        // GetItem: an account's daily ABDM cap counts its other clinics too (#403).
        role.addToPolicy(new PolicyStatement({ actions: ['dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem'], resources: [tableArn(noncesTableName)] }));
        role.addToPolicy(new PolicyStatement({
            actions: ['dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem', 'dynamodb:DeleteItem', 'dynamodb:Scan'],
            resources: [tableArn(pairingTableName)]
        }));
        // The clinic row also names the active device; activation updates it in its transaction.
        role.addToPolicy(new PolicyStatement({ actions: ['dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem'], resources: [tableArn(clinicIdsTableName)] }));

        // Cloud plans (#403): the relay only reads a clinic's account.
        role.addToPolicy(new PolicyStatement({ actions: ['dynamodb:GetItem'], resources: [tableArn(accountsTableName)] }));

        // The mailbox (#155): put sealed items, list and acknowledge them for
        // the paired desktop, and purge a replaced device's mail.
        role.addToPolicy(new PolicyStatement({
            actions: ['dynamodb:PutItem', 'dynamodb:Query', 'dynamodb:BatchWriteItem'],
            resources: [tableArn(mailboxTableName)]
        }));
        role.addToPolicy(new PolicyStatement({
            actions: ['s3:PutObject', 's3:GetObject', 's3:DeleteObject'],
            resources: [mailboxBucket.arnForObjects('mailbox/*')]
        }));
        role.addToPolicy(new PolicyStatement({
            actions: ['s3:ListBucket'],
            resources: [mailboxBucket.bucketArn],
            conditions: { StringLike: { 's3:prefix': 'mailbox/*' } }
        }));
        // The doorbell, and one IoT certificate per paired desktop.
        role.addToPolicy(new PolicyStatement({
            actions: ['iot:Publish'],
            resources: [this.formatArn({ service: 'iot', resource: 'topic', resourceName: `${doorbellTopicPrefix}/*` })]
        }));
        role.addToPolicy(new PolicyStatement({ actions: ['iot:CreateCertificateFromCsr'], resources: ['*'] }));
        role.addToPolicy(new PolicyStatement({
            // AWS lists the certificate as the resource that attaching one to
            // a thing is authorised against. The thing statement below grants
            // the two actions as well, so it holds either way.
            actions: ['iot:UpdateCertificate', 'iot:DeleteCertificate', 'iot:AttachPolicy', 'iot:DetachPolicy', 'iot:AttachThingPrincipal', 'iot:DetachThingPrincipal'],
            resources: [this.formatArn({ service: 'iot', resource: 'cert', resourceName: '*' })]
        }));
        role.addToPolicy(new PolicyStatement({
            actions: ['iot:AttachPolicy', 'iot:DetachPolicy'],
            resources: [this.formatArn({ service: 'iot', resource: 'policy', resourceName: iotPolicyName })]
        }));
        role.addToPolicy(new PolicyStatement({
            actions: ['iot:CreateThing', 'iot:UpdateThing', 'iot:DeleteThing', 'iot:ListThingPrincipals', 'iot:AttachThingPrincipal', 'iot:DetachThingPrincipal'],
            resources: [this.formatArn({ service: 'iot', resource: 'thing', resourceName: 'dev_*' })]
        }));

        // Each build is uploaded once, named by its content hash, at the
        // bucket root (objectKeys reports keys without a prefix). The
        // revision pins that object's version, so a new build means a new
        // revision.
        const code = new BucketDeployment(this, 'Code', {
            sources: [Source.asset(props.codeDir)],
            destinationBucket: codeBucket,
            extract: false,
            prune: false,
            retainOnDelete: true
        });

        const webFunction = new CfnWebFunction(this, 'Function', { functionName });

        const revision = new CfnWebFunctionRevision(this, 'Revision', {
            functionName,
            description: 'ABDM relay',
            buildConfig: {
                codeConfig: {
                    s3Object: {
                        bucket: codeBucket.bucketName,
                        key: Fn.select(0, code.objectKeys),
                        versionId: Fn.select(0, code.objectVersionIds)
                    }
                },
                runtimeConfig: { runtime: 'nodejs24.x' }
            },
            serviceConfig: {
                executionRoleArn: role.roleArn,
                timeoutSeconds: RELAY_LIMITS.timeoutSeconds,
                maxConcurrencyPerEnvironment: RELAY_LIMITS.maxConcurrencyPerEnvironment[stage],
                environmentVariables: {
                    ABDM_ENV: stage === 'production' ? 'production' : 'sandbox',
                    ABDM_CLIENT_ID_PARAM: relayParam(stage, 'abdm-client-id'),
                    ABDM_CLIENT_SECRET_PARAM: relayParam(stage, 'abdm-client-secret'),
                    DEVICES_TABLE: devicesTableName,
                    NONCES_TABLE: noncesTableName,
                    PAIRING_TABLE: pairingTableName,
                    CLINIC_IDS_TABLE: clinicIdsTableName,
                    ACCOUNTS_TABLE: accountsTableName,
                    PLAN_DEFAULT: props.planDefault === 'free' ? 'free' : 'legacy',
                    PAIRING_PEPPER_PARAM: relayParam(stage, 'pairing-pepper'),
                    BRIDGE_URL: `https://${bridgeDomain}`,
                    OPS_USER_POOL_ID: core('ops-user-pool-id'),
                    OPS_CLIENT_ID: core('ops-client-id'),
                    OPS_AUTH_DOMAIN: core('ops-auth-domain'),
                    MAILBOX_TABLE: mailboxTableName,
                    MAILBOX_BUCKET: mailboxBucket.bucketName,
                    IOT_DATA_ENDPOINT: core('iot-data-endpoint'),
                    IOT_POLICY_NAME: iotPolicyName,
                    DOORBELL_TOPIC_PREFIX: doorbellTopicPrefix,
                    ...(props.webOrigins ? { WEB_ORIGINS: props.webOrigins, WAKE_KEY_PARAM: relayParam(stage, 'wake-key') } : {}),
                    ...(props.gatewayIssuer ? { ABDM_GATEWAY_ISSUER: props.gatewayIssuer } : {})
                },
                telemetryConfig: {
                    loggingConfig: { logGroup: logGroup.logGroupName, applicationLogLevel: 'INFO', systemLogLevel: 'WARN' }
                }
            }
        });
        revision.node.addDependency(webFunction);
        revision.node.addDependency(code, role);

        // HomeRegion keeps a VPC connector with NAT possible if ABDM ever
        // asks for fixed egress IPs.
        const endpoint = new CfnWebFunctionEndpoint(this, 'Endpoint', {
            functionName,
            endpointName: 'bridge',
            endpointType: 'HomeRegion',
            authType: 'IamAuth',
            revisionWeights: [{ revisionId: revision.attrRevisionId, weight: 100 }],
            scalingConfig: { maxEnvironments: RELAY_LIMITS.maxEnvironments },
            throttleConfig: { rateLimit: RELAY_LIMITS.rateLimitPerSecond }
        });
        endpoint.node.addDependency(webFunction);

        // CloudFront signs every origin request (SigV4) and keeps the
        // caller's own Authorization header, which carries ABDM's JWT.
        const oac = new CfnOriginAccessControl(this, 'OriginAccessControl', {
            originAccessControlConfig: {
                name: `${functionName}-oac`,
                originAccessControlOriginType: 'lambda',
                signingBehavior: 'always-amz-auth',
                signingProtocol: 'sigv4'
            }
        });

        // Writes the viewer's IP into x-nd-viewer-ip on every request,
        // replacing anything the client sent; pairing rate limits use it.
        const viewerIp = new CloudFrontFunction(this, 'ViewerIp', {
            functionName: `${functionName}-viewer-ip`,
            runtime: FunctionRuntime.JS_2_0,
            code: FunctionCode.fromInline([
                'function handler(event) {',
                "  event.request.headers['x-nd-viewer-ip'] = { value: event.viewer.ip };",
                '  return event.request;',
                '}'
            ].join('\n'))
        });

        const distribution = new Distribution(this, 'Distribution', {
            comment: `NalamDesk ABDM bridge (${stage})`,
            domainNames: [bridgeDomain],
            certificate: Certificate.fromCertificateArn(this, 'Certificate', core('bridge-certificate-arn')),
            // The bridge is on CloudFront's Free flat-rate plan, which needs a
            // WAF web ACL attached at all times; CloudFront created it when the
            // plan was chosen in the console. Leaving WebACLId out would make a
            // deploy try to detach it, which the plan refuses (or knocks the
            // distribution off the plan). Its ARN is kept by hand in Parameter
            // Store, and a deploy fails clearly if it is missing.
            webAclId: StringParameter.valueForStringParameter(this, relayParam(stage, 'web-acl-arn')),
            minimumProtocolVersion: SecurityPolicyProtocol.TLS_V1_2_2021,
            httpVersion: HttpVersion.HTTP2_AND_3,
            // Flat-rate plans serve from every edge and drop any price class;
            // setting one here would clash with the plan on the next deploy.
            priceClass: PriceClass.PRICE_CLASS_ALL,
            enableLogging: false,
            defaultBehavior: {
                origin: new HttpOrigin(endpoint.attrDomainName, {
                    protocolPolicy: OriginProtocolPolicy.HTTPS_ONLY
                }),
                allowedMethods: AllowedMethods.ALLOW_ALL,
                viewerProtocolPolicy: ViewerProtocolPolicy.HTTPS_ONLY,
                cachePolicy: CachePolicy.CACHING_DISABLED,
                // Lambda routes on Host, so the viewer's Host must not reach it.
                originRequestPolicy: OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
                compress: false,
                functionAssociations: [{ function: viewerIp, eventType: FunctionEventType.VIEWER_REQUEST }]
            }
        });
        const cfnDistribution = distribution.node.defaultChild as import('aws-cdk-lib/aws-cloudfront').CfnDistribution;
        cfnDistribution.addPropertyOverride('DistributionConfig.Origins.0.OriginAccessControlId', oac.attrId);

        // Only this distribution may invoke the endpoint.
        new CfnResourcePolicy(this, 'InvokePolicy', {
            resourceArn: webFunction.attrFunctionArn,
            policyDocument: {
                Version: '2012-10-17',
                Statement: [{
                    Sid: 'CloudFrontOnly',
                    Effect: Effect.ALLOW,
                    Principal: { Service: 'cloudfront.amazonaws.com' },
                    Action: 'lambda:InvokeWebFunctionEndpoint',
                    // The statement must name the endpoint; the function ARN alone matches nothing.
                    Resource: `${webFunction.attrFunctionArn}/endpoint/${endpoint.endpointName}`,
                    Condition: { ArnLike: { 'aws:SourceArn': distribution.distributionArn } }
                }]
            }
        }).node.addDependency(endpoint);

        const zone = HostedZone.fromHostedZoneAttributes(this, 'Zone', {
            hostedZoneId: core('hosted-zone-id'),
            zoneName: props.zoneName
        });
        const target = RecordTarget.fromAlias(new CloudFrontTarget(distribution));
        new ARecord(this, 'BridgeA', { zone, recordName: bridgeDomain, target });
        new AaaaRecord(this, 'BridgeAaaa', { zone, recordName: bridgeDomain, target });

        new CfnOutput(this, 'BridgeUrl', { value: `https://${bridgeDomain}`, description: 'Register this as the bridge URL for the ABDM Client ID' });
        new CfnOutput(this, 'OpsConsoleUrl', { value: `https://${bridgeDomain}/ops/` });
        new CfnOutput(this, 'EndpointDomain', { value: endpoint.attrDomainName });
        new CfnOutput(this, 'DistributionId', { value: distribution.distributionId });
        new CfnOutput(this, 'CredentialParameters', {
            value: `${relayParam(stage, 'abdm-client-id')} ${relayParam(stage, 'abdm-client-secret')} ${relayParam(stage, 'pairing-pepper')}`,
            description: 'Create all three before first use: aws ssm put-parameter --type SecureString'
        });
    }
}
