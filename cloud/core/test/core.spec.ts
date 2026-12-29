import { physicalName } from '../lib/contract.js';
import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { CoreEdgeStack } from '../lib/edge-stack.js';
import { CoreStack } from '../lib/core-stack.js';

function synth(webOrigins?: string) {
    const app = new App();
    const env = { account: '123456789012' };
    const edge = new CoreEdgeStack(app, 'Edge', {
        env: { ...env, region: 'us-east-1' }, crossRegionReferences: true,
        zoneName: 'example.in', bridgeDomain: 'abdm-sandbox.example.in', bookingDomain: 'book-sandbox.example.in'
    });
    const core = new CoreStack(app, 'Core', {
        env: { ...env, region: 'ap-south-1' }, crossRegionReferences: true,
        stage: 'sandbox', zone: edge.zone,
        bridgeDomain: 'abdm-sandbox.example.in', bridgeCertificate: edge.bridgeCertificate,
        bookingDomain: 'book-sandbox.example.in', bookingCertificate: edge.bookingCertificate,
        budgetEmail: 'ops@example.in', webOrigins
    });
    return { edge: Template.fromStack(edge), core: Template.fromStack(core) };
}

describe('Core stacks', () => {
    const { edge, core } = synth();

    it('creates the zone and DNS-validated certificates in us-east-1', () => {
        edge.resourceCountIs('AWS::Route53::HostedZone', 1);
        edge.hasResourceProperties('AWS::CertificateManager::Certificate', { DomainName: 'abdm-sandbox.example.in', ValidationMethod: 'DNS' });
        edge.hasResourceProperties('AWS::CertificateManager::Certificate', { DomainName: 'book-sandbox.example.in', ValidationMethod: 'DNS' });
    });

    it('keeps the device registry with lookups by HIP ID and data push token', () => {
        core.hasResource('AWS::DynamoDB::GlobalTable', {
            DeletionPolicy: 'Retain',
            Properties: Match.objectLike({
                KeySchema: [{ AttributeName: 'deviceId', KeyType: 'HASH' }],
                GlobalSecondaryIndexes: Match.arrayWith([
                    Match.objectLike({ IndexName: 'byHipId' }),
                    Match.objectLike({ IndexName: 'byDataPushToken' })
                ])
            })
        });
    });

    it('expires pairing requests and nonces by TTL', () => {
        for (const key of ['hfrId', 'nonceKey']) {
            core.hasResourceProperties('AWS::DynamoDB::GlobalTable', {
                KeySchema: [{ AttributeName: key, KeyType: 'HASH' }],
                TimeToLiveSpecification: { AttributeName: 'expiresAt', Enabled: true }
            });
        }
    });

    it('requires TOTP MFA on the ops pool and has no self sign-up', () => {
        core.hasResourceProperties('AWS::Cognito::UserPool', {
            MfaConfiguration: 'ON',
            EnabledMfas: ['SOFTWARE_TOKEN_MFA'],
            AdminCreateUserConfig: { AllowAdminCreateUserOnly: true }
        });
        core.hasResourceProperties('AWS::Cognito::UserPoolGroup', { GroupName: 'ops' });
    });

    it('keeps one clinic ID per HFR ID, retained', () => {
        core.hasResourceProperties('AWS::DynamoDB::GlobalTable', {
            KeySchema: [{ AttributeName: 'hipId', KeyType: 'HASH' }],
            Replicas: [Match.objectLike({ DeletionProtectionEnabled: true })]
        });
    });

    it('keeps cloud plan accounts, retained with point-in-time recovery', () => {
        core.hasResourceProperties('AWS::DynamoDB::GlobalTable', {
            KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
            Replicas: [Match.objectLike({ DeletionProtectionEnabled: true, PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true } })]
        });
    });

    it('gives the ops console a public PKCE client and a managed login domain', () => {
        core.hasResourceProperties('AWS::Cognito::UserPoolClient', {
            GenerateSecret: false,
            AllowedOAuthFlows: ['code'],
            AllowedOAuthScopes: ['openid'],
            CallbackURLs: ['https://abdm-sandbox.example.in/ops/'],
            SupportedIdentityProviders: ['COGNITO'],
            PreventUserExistenceErrors: 'ENABLED'
        });
        core.hasResourceProperties('AWS::Cognito::UserPoolDomain', { Domain: 'nalamdesk-ops-sandbox', ManagedLoginVersion: 2 });
        // Branded managed login: one light and one dark logo, and no change to how anyone signs in.
        const logo = (mode: string) => Match.objectLike({
            Category: 'FORM_LOGO', ColorMode: mode, Extension: 'PNG', Bytes: Match.stringLikeRegexp('^iVBORw0KGgo') // PNG's first bytes
        });
        core.hasResourceProperties('AWS::Cognito::ManagedLoginBranding', { Assets: [logo('LIGHT'), logo('DARK')] });
        // Cognito's limits, which it only checks while deploying: a logo's width
        // is 1 to 4 times its height, and each image is under 1 MB.
        const [branding] = Object.values(core.findResources('AWS::Cognito::ManagedLoginBranding')) as any[];
        for (const asset of branding.Properties.Assets) {
            const png = Buffer.from(asset.Bytes, 'base64');
            const ratio = png.readUInt32BE(16) / png.readUInt32BE(20); // width and height, from the PNG header
            expect(ratio).toBeGreaterThanOrEqual(1);
            expect(ratio).toBeLessThanOrEqual(4);
            expect(png.length).toBeLessThan(1_000_000);
        }
    });

    it('gives NalamBook\'s review page its own client on the same staff pool', () => {
        core.hasResourceProperties('AWS::Cognito::UserPoolClient', {
            GenerateSecret: false,
            AllowedOAuthFlows: ['code'],
            CallbackURLs: ['https://book-sandbox.example.in/review']
        });
        core.resourceCountIs('AWS::Cognito::ManagedLoginBranding', 2);
        core.resourceCountIs('AWS::Cognito::UserPool', 1);
    });

    it('makes a versioned, SSE-S3, private code bucket that Lambda can read', () => {
        core.hasResourceProperties('AWS::S3::Bucket', {
            VersioningConfiguration: { Status: 'Enabled' },
            BucketEncryption: { ServerSideEncryptionConfiguration: [{ ServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' } }] },
            PublicAccessBlockConfiguration: Match.objectLike({ BlockPublicPolicy: true, RestrictPublicBuckets: true })
        });
        const policy = JSON.stringify(core.findResources('AWS::S3::BucketPolicy'));
        expect(policy).toContain('lambda.amazonaws.com');
        expect(policy).toContain('s3:GetObjectVersion');
    });

    it('alerts on a $10 monthly budget', () => {
        core.hasResourceProperties('AWS::Budgets::Budget', {
            Budget: Match.objectLike({ BudgetLimit: { Amount: 10, Unit: 'USD' }, TimeUnit: 'MONTHLY' })
        });
    });

    describe('budget alerts', () => {
        const budgets = () => Object.values(core.findResources('AWS::Budgets::Budget')) as any[];
        const byName = (name: string) => budgets().find((b) => b.Properties.Budget.BudgetName === name)!.Properties;
        const alerts = (props: any) => props.NotificationsWithSubscribers.map((n: any) =>
            `${n.Notification.NotificationType} > ${n.Notification.Threshold}% -> ${n.Subscribers.map((s: any) => `${s.SubscriptionType}:${s.Address}`).join(',')}`);

        it('has a monthly, a daily and a daily CloudFront budget', () => {
            expect(budgets().map((b) => b.Properties.Budget.BudgetName).sort()).toEqual([
                'nalamdesk-sandbox-daily', 'nalamdesk-sandbox-daily-cloudfront', 'nalamdesk-sandbox-monthly-gross'
            ]);
        });

        it('counts spend before credits and refunds, so credits cannot hide a flood', () => {
            for (const b of budgets()) {
                expect(b.Properties.Budget.CostTypes).toEqual({ IncludeCredit: false, IncludeRefund: false });
            }
        });

        it('emails at 50% and 100% of $2 a day', () => {
            const daily = byName('nalamdesk-sandbox-daily');
            expect(daily.Budget).toMatchObject({ BudgetType: 'COST', TimeUnit: 'DAILY', BudgetLimit: { Amount: 2, Unit: 'USD' } });
            expect(alerts(daily)).toEqual(['ACTUAL > 50% -> EMAIL:ops@example.in', 'ACTUAL > 100% -> EMAIL:ops@example.in']);
        });

        it('emails when CloudFront alone passes $0.50 a day', () => {
            const cloudFront = byName('nalamdesk-sandbox-daily-cloudfront');
            expect(cloudFront.Budget).toMatchObject({
                TimeUnit: 'DAILY', BudgetLimit: { Amount: 0.5, Unit: 'USD' }, CostFilters: { Service: ['Amazon CloudFront'] }
            });
            expect(alerts(cloudFront)).toEqual(['ACTUAL > 100% -> EMAIL:ops@example.in']);
        });

        it('keeps the monthly alerts at 80% actual and 100% forecast', () => {
            expect(alerts(byName('nalamdesk-sandbox-monthly-gross'))).toEqual([
                'ACTUAL > 80% -> EMAIL:ops@example.in', 'FORECASTED > 100% -> EMAIL:ops@example.in'
            ]);
        });

        it('only alerts: no budget actions, which could stop or lock anything', () => {
            expect(core.findResources('AWS::Budgets::BudgetsAction')).toEqual({});
        });
    });

    it('keeps mailbox items for 48 hours at most', () => {
        core.hasResourceProperties('AWS::DynamoDB::GlobalTable', {
            KeySchema: [{ AttributeName: 'clinicId', KeyType: 'HASH' }, { AttributeName: 'itemId', KeyType: 'RANGE' }],
            TimeToLiveSpecification: { AttributeName: 'expiresAt', Enabled: true }
        });
        core.hasResourceProperties('AWS::S3::Bucket', {
            LifecycleConfiguration: { Rules: [Match.objectLike({ Prefix: 'mailbox/', ExpirationInDays: 2, Status: 'Enabled' })] },
            PublicAccessBlockConfiguration: Match.objectLike({ BlockPublicAcls: true, RestrictPublicBuckets: true })
        });
    });

    it('lets only the hosted app\'s pages read large mail in a browser', () => {
        core.hasResourceProperties('AWS::S3::Bucket', { LifecycleConfiguration: Match.anyValue(), CorsConfiguration: Match.absent() });
        synth('https://sealed.example.in').core.hasResourceProperties('AWS::S3::Bucket', {
            CorsConfiguration: { CorsRules: [{ AllowedMethods: ['GET'], AllowedOrigins: ['https://sealed.example.in'] }] }
        });
    });

    it('lets a desktop connect only as itself and receive only its clinic doorbell', () => {
        const policies = core.findResources('AWS::IoT::Policy');
        expect(Object.keys(policies)).toHaveLength(1);
        const [policy] = Object.values(policies) as any[];
        expect(policy.Properties.PolicyName).toBe('nalamdesk-sandbox-device');
        const statements = policy.Properties.PolicyDocument.Statement;
        expect(statements.map((s: any) => s.Action)).toEqual(['iot:Connect', 'iot:Subscribe', 'iot:Receive']);
        expect(JSON.stringify(statements[0])).toContain('client/${iot:Connection.Thing.ThingName}');
        expect(statements[0].Condition).toEqual({ Bool: { 'iot:Connection.Thing.IsAttached': 'true' } });
        expect(JSON.stringify(statements[1])).toContain('topicfilter/nalamdesk/sandbox/clinic/${iot:Connection.Thing.Attributes[clinicId]}/mail');
        expect(JSON.stringify(statements[2])).toContain('topic/nalamdesk/sandbox/clinic/${iot:Connection.Thing.Attributes[clinicId]}/mail');
        expect(JSON.stringify(policy)).not.toContain('iot:Publish');
    });

    it('records device presence and alarms on refused device logins', () => {
        const rules = JSON.stringify(core.findResources('AWS::IoT::TopicRule'));
        expect(rules).toContain("FROM '$aws/events/presence/+/+'");
        core.hasResourceProperties('AWS::CloudWatch::Alarm', { Namespace: 'AWS/IoT', MetricName: 'Connection.AuthNError' });
        core.hasResourceProperties('AWS::SNS::Subscription', { Protocol: 'email', Endpoint: 'ops@example.in' });
    });

    it('publishes the shared names in Parameter Store', () => {
        for (const name of ['devices-table-name', 'code-bucket-name', 'hosted-zone-id', 'bridge-certificate-arn', 'bridge-domain', 'clinic-ids-table-name', 'accounts-table-name', 'ops-client-id', 'ops-auth-domain', 'review-client-id',
            'mailbox-table-name', 'mailbox-bucket-name', 'iot-data-endpoint', 'iot-policy-name', 'doorbell-topic-prefix', 'device-presence-table-name']) {
            core.hasResourceProperties('AWS::SSM::Parameter', { Name: `/nalamdesk/sandbox/core/${name}` });
        }
    });
});

describe('physical names', () => {
    it('names production by convention and leaves the sandbox as it was built', () => {
        expect(physicalName('production', 'core-devices')).toBe('nalamdesk-prod-core-devices');
        expect(physicalName('production', 'backup-api', 'nalamdesk-backup-api-production')).toBe('nalamdesk-prod-backup-api');
        expect(physicalName('sandbox', 'core-devices')).toBeUndefined();
        expect(physicalName('sandbox', 'backup-api', 'nalamdesk-backup-api-sandbox')).toBe('nalamdesk-backup-api-sandbox');
    });
});
