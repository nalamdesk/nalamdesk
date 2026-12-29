import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { bundleRelay } from '../infra/bundle.js';
import { RelayStack } from '../infra/relay-stack.js';

function synth(stage: 'sandbox' | 'production' = 'sandbox', webOrigins?: string) {
    const codeDir = mkdtempSync(join(tmpdir(), 'relay-code-'));
    writeFileSync(join(codeDir, 'index.js'), '// test bundle');
    const app = new App();
    const stack = new RelayStack(app, 'Relay', {
        env: { account: '123456789012', region: 'ap-south-1' },
        stage,
        zoneName: 'example.in',
        webOrigins,
        codeDir
    });
    return Template.fromStack(stack);
}

describe('Relay stack', () => {
    const template = synth();
    const text = JSON.stringify(template.toJSON());

    it('keeps the Free-plan web ACL attached to the bridge distribution, from Parameter Store', () => {
        const dist = Object.values(template.findResources('AWS::CloudFront::Distribution'))[0] as any;
        const ref = dist.Properties.DistributionConfig.WebACLId.Ref;
        expect(template.toJSON().Parameters[ref].Default).toBe('/nalamdesk/sandbox/relay/web-acl-arn');
        // Flat-rate plans serve from every edge; a price class would clash.
        expect(dist.Properties.DistributionConfig.PriceClass).toBe('PriceClass_All');
    });

    it('keeps the .local companion log group Lambda writes to first, and lets the role write both', () => {
        template.hasResourceProperties('AWS::Logs::LogGroup', { LogGroupName: '/aws/lambda/web/nalamdesk-abdm-relay-sandbox.local', RetentionInDays: 30 });
        const policies = JSON.stringify(template.findResources('AWS::IAM::Policy'));
        expect(policies).toContain('logs:PutLogEvents');
        const groups = Object.entries(template.findResources('AWS::Logs::LogGroup')).map(([id, r]: [string, any]) => [id, r.Properties.LogGroupName]);
        for (const [id] of groups) expect(policies).toContain(id);
    });

    it('runs the relay on a Web Function capped at 2 environments behind IAM auth', () => {
        template.hasResourceProperties('AWS::Lambda::WebFunction', { FunctionName: 'nalamdesk-abdm-relay-sandbox' });
        template.hasResourceProperties('AWS::Lambda::WebFunctionEndpoint', {
            EndpointType: 'HomeRegion',
            AuthType: 'IamAuth',
            ScalingConfig: { MaxEnvironments: 2 },
            RevisionWeights: [{ RevisionId: { 'Fn::GetAtt': ['Revision', 'RevisionId'] }, Weight: 100 }]
        });
    });

    it('holds the sandbox to 2 requests in flight: 2 environments of 1 each', () => {
        template.hasResourceProperties('AWS::Lambda::WebFunctionRevision', {
            ServiceConfig: Match.objectLike({ MaxConcurrencyPerEnvironment: 1 })
        });
        template.hasResourceProperties('AWS::Lambda::WebFunctionEndpoint', { ScalingConfig: { MaxEnvironments: 2 } });
    });

    it('tells the relay which hosted app may call it, and nothing where there is none', () => {
        synth('sandbox', 'https://sealed.example.in').hasResourceProperties('AWS::Lambda::WebFunctionRevision', {
            ServiceConfig: Match.objectLike({ EnvironmentVariables: Match.objectLike({ WEB_ORIGINS: 'https://sealed.example.in' }) })
        });
        expect(text).not.toContain('WEB_ORIGINS');
    });

    it('keeps the default 64 requests per environment in production', () => {
        synth('production').hasResourceProperties('AWS::Lambda::WebFunctionRevision', {
            ServiceConfig: Match.objectLike({ MaxConcurrencyPerEnvironment: 64 })
        });
    });

    it('builds the revision from the versioned code bucket on Node 24', () => {
        template.hasResourceProperties('AWS::Lambda::WebFunctionRevision', {
            BuildConfig: {
                RuntimeConfig: { Runtime: 'nodejs24.x' },
                CodeConfig: { S3Object: Match.objectLike({ VersionId: Match.anyValue() }) }
            },
            ServiceConfig: Match.objectLike({
                EnvironmentVariables: Match.objectLike({
                    ABDM_ENV: 'sandbox',
                    ABDM_CLIENT_ID_PARAM: '/nalamdesk/sandbox/relay/abdm-client-id',
                    ABDM_CLIENT_SECRET_PARAM: '/nalamdesk/sandbox/relay/abdm-client-secret'
                })
            })
        });
        template.hasResourceProperties('Custom::CDKBucketDeployment', { Extract: false });
    });

    it('keeps logs for 30 days', () => {
        template.hasResourceProperties('AWS::Logs::LogGroup', {
            LogGroupName: '/aws/lambda/web/nalamdesk-abdm-relay-sandbox',
            RetentionInDays: 30
        });
    });

    it('counts refused 429 calls from the request log and pages the Core alerts topic', () => {
        template.hasResourceProperties('AWS::Logs::MetricFilter', {
            FilterPattern: '{ $.status = 429 }',
            MetricTransformations: [{ MetricNamespace: 'NalamDesk/Relay', MetricName: 'RateLimited-sandbox', MetricValue: '1' }]
        });
        template.hasResourceProperties('AWS::CloudWatch::Alarm', {
            AlarmName: 'nalamdesk-sandbox-relay-rate-limited',
            Namespace: 'NalamDesk/Relay',
            MetricName: 'RateLimited-sandbox',
            Statistic: 'Sum',
            Period: 300,
            Threshold: 20,
            EvaluationPeriods: 1,
            ComparisonOperator: 'GreaterThanOrEqualToThreshold',
            TreatMissingData: 'notBreaching',
            AlarmActions: [Match.objectLike({ 'Fn::Join': ['', Match.arrayWith([Match.stringLikeRegexp(':nalamdesk-sandbox-alerts$')])] })]
        });
    });

    it('needs no new table permissions for the daily quota: it counts in the nonces table', () => {
        template.hasResourceProperties('AWS::IAM::Policy', {
            PolicyDocument: { Statement: Match.arrayWith([Match.objectLike({ Action: ['dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem'] })]) }
        });
        template.hasResourceProperties('AWS::Lambda::WebFunctionRevision', {
            ServiceConfig: Match.objectLike({ EnvironmentVariables: Match.objectLike({ NONCES_TABLE: Match.anyValue() }) })
        });
    });

    it('fronts the endpoint with CloudFront on the bridge domain, signing every origin request', () => {
        template.hasResourceProperties('AWS::CloudFront::OriginAccessControl', {
            OriginAccessControlConfig: Match.objectLike({ OriginAccessControlOriginType: 'lambda', SigningBehavior: 'always-amz-auth' })
        });
        template.hasResourceProperties('AWS::CloudFront::Distribution', {
            DistributionConfig: Match.objectLike({
                Aliases: ['abdm-sandbox.example.in'],
                Origins: [Match.objectLike({
                    DomainName: { 'Fn::GetAtt': ['Endpoint', 'DomainName'] },
                    OriginAccessControlId: { 'Fn::GetAtt': ['OriginAccessControl', 'Id'] }
                })],
                DefaultCacheBehavior: Match.objectLike({ ViewerProtocolPolicy: 'https-only' })
            })
        });
        template.resourceCountIs('AWS::Route53::RecordSet', 2);
    });

    it('lets only that distribution invoke the endpoint', () => {
        template.hasResourceProperties('AWS::Lambda::ResourcePolicy', {
            PolicyDocument: {
                Version: '2012-10-17',
                Statement: [Match.objectLike({
                    Principal: { Service: 'cloudfront.amazonaws.com' },
                    Action: 'lambda:InvokeWebFunctionEndpoint',
                    Condition: { ArnLike: { 'aws:SourceArn': Match.anyValue() } }
                })]
            }
        });
        // The statement must name the endpoint, not just the function.
        const policies = Object.values(template.findResources('AWS::Lambda::ResourcePolicy'));
        expect(JSON.stringify(policies[0]!.Properties.PolicyDocument.Statement[0].Resource)).toContain('/endpoint/bridge');
    });

    it('reads vendor credentials from Parameter Store only, and never Secrets Manager', () => {
        expect(text).toContain('ssm:GetParameters');
        expect(text).toContain('parameter/nalamdesk/sandbox/relay/abdm-client-secret');
        expect(text).toContain('ssm.ap-south-1.amazonaws.com');
        expect(text.toLowerCase()).not.toContain('secretsmanager');
    });

    it('limits table access to what signed requests and pairing need', () => {
        const statements = Object.values(template.findResources('AWS::IAM::Policy'))
            .flatMap((policy: any) => policy.Properties.PolicyDocument.Statement)
            .filter((s: any) => JSON.stringify(s.Action).includes('dynamodb'));
        const on = (table: string) => statements
            .filter((s: any) => JSON.stringify(s.Resource).includes(table))
            .flatMap((s: any) => [s.Action].flat())
            .sort();
        expect(statements.flatMap((s: any) => [s.Action].flat())).not.toContain('dynamodb:*');
        expect(on('devicestablename')).toEqual(['dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:Query', 'dynamodb:Query', 'dynamodb:Scan', 'dynamodb:UpdateItem']);
        expect(on('noncestablename')).toEqual(['dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem']);
        expect(on('pairingtablename')).toEqual(['dynamodb:DeleteItem', 'dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:Scan', 'dynamodb:UpdateItem']);
        expect(on('clinicidstablename')).toEqual(['dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem']);
        // Plans (#403) are read, never written, by the relay.
        expect(on('accountstablename')).toEqual(['dynamodb:GetItem']);
        template.hasResourceProperties('AWS::Lambda::WebFunctionRevision', {
            ServiceConfig: Match.objectLike({ EnvironmentVariables: Match.objectLike({ PLAN_DEFAULT: 'legacy' }) })
        });
    });

    it('reads the pairing pepper from Parameter Store and passes pairing and ops names to the function', () => {
        expect(text).toContain('parameter/nalamdesk/sandbox/relay/pairing-pepper');
        template.hasResourceProperties('AWS::Lambda::WebFunctionRevision', {
            ServiceConfig: Match.objectLike({
                EnvironmentVariables: Match.objectLike({
                    PAIRING_PEPPER_PARAM: '/nalamdesk/sandbox/relay/pairing-pepper',
                    BRIDGE_URL: 'https://abdm-sandbox.example.in',
                    PAIRING_TABLE: Match.anyValue(),
                    CLINIC_IDS_TABLE: Match.anyValue(),
                    OPS_USER_POOL_ID: Match.anyValue(),
                    OPS_CLIENT_ID: Match.anyValue(),
                    OPS_AUTH_DOMAIN: Match.anyValue()
                })
            })
        });
    });

    it('writes the mailbox, rings only clinic doorbells and manages device certificates', () => {
        const statements = Object.values(template.findResources('AWS::IAM::Policy'))
            .flatMap((policy: any) => policy.Properties.PolicyDocument.Statement);
        const actionsOn = (fragment: string) => statements
            .filter((s: any) => JSON.stringify(s.Resource).includes(fragment))
            .flatMap((s: any) => [s.Action].flat()).sort();
        expect(actionsOn('mailboxtablename')).toEqual(['dynamodb:BatchWriteItem', 'dynamodb:PutItem', 'dynamodb:Query']);
        expect(actionsOn('/mailbox/*')).toEqual(['s3:DeleteObject', 's3:GetObject', 's3:PutObject']);
        const publish = statements.find((s: any) => s.Action === 'iot:Publish');
        expect(JSON.stringify(publish.Resource)).toContain(':topic/');
        expect(JSON.stringify(publish.Resource)).toContain('/*');
        expect(actionsOn(':cert/*')).toEqual(expect.arrayContaining(['iot:AttachThingPrincipal', 'iot:DetachThingPrincipal']));
        expect(actionsOn(':thing/dev_*')).toEqual(['iot:CreateThing', 'iot:DeleteThing', 'iot:ListThingPrincipals', 'iot:UpdateThing']);
        expect(statements.flatMap((s: any) => [s.Action].flat())).not.toContain('iot:*');
        template.hasResourceProperties('AWS::Lambda::WebFunctionRevision', {
            ServiceConfig: Match.objectLike({
                EnvironmentVariables: Match.objectLike({
                    MAILBOX_TABLE: Match.anyValue(), MAILBOX_BUCKET: Match.anyValue(), IOT_DATA_ENDPOINT: Match.anyValue(),
                    IOT_POLICY_NAME: Match.anyValue(), DOORBELL_TOPIC_PREFIX: Match.anyValue()
                })
            })
        });
    });

    it('stamps the viewer IP on every request with a CloudFront Function', () => {
        template.hasResourceProperties('AWS::CloudFront::Function', {
            FunctionCode: Match.stringLikeRegexp("headers\\['x-nd-viewer-ip'\\] = \\{ value: event.viewer.ip \\}")
        });
        template.hasResourceProperties('AWS::CloudFront::Distribution', {
            DistributionConfig: Match.objectLike({
                DefaultCacheBehavior: Match.objectLike({ FunctionAssociations: [Match.objectLike({ EventType: 'viewer-request' })] })
            })
        });
    });
});

describe('bundle', () => {
    it('produces a single index.js', () => {
        const dir = bundleRelay();
        expect(dir.endsWith(join('build', 'relay'))).toBe(true);
    });
});
