import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BookingStack, headersFor, headersFunction, SECURITY_HEADERS, SITE_CSP } from '../lib/booking-stack.js';

function synth(stage: 'sandbox' | 'production' = 'sandbox', onFlatRatePlan?: boolean, webOrigins?: string) {
    const codeDir = mkdtempSync(join(tmpdir(), 'booking-code-'));
    writeFileSync(join(codeDir, 'index.js'), '');
    const app = new cdk.App();
    const stack = new BookingStack(app, 'Test', {
        env: { account: '111111111111', region: 'ap-south-1' },
        stage,
        zoneName: 'example.in',
        codeDir,
        onFlatRatePlan,
        webOrigins
    });
    return Template.fromStack(stack);
}

describe('BookingStack', () => {
    const t = synth();

    it('keeps the .local companion log group Lambda writes to first, and lets the role write both', () => {
        t.hasResourceProperties('AWS::Logs::LogGroup', { LogGroupName: '/aws/lambda/web/nalamdesk-booking-api-sandbox.local', RetentionInDays: 30 });
        const policies = JSON.stringify(t.findResources('AWS::IAM::Policy'));
        expect(policies).toContain('logs:PutLogEvents');
        const groups = Object.entries(t.findResources('AWS::Logs::LogGroup')).map(([id, r]: [string, any]) => [id, r.Properties.LogGroupName]);
        for (const [id] of groups) expect(policies).toContain(id);
    });

    it('tells the API whose pages may call it from a browser, only where that is set', () => {
        expect(JSON.stringify(t.toJSON())).not.toContain('WEB_ORIGINS');
        expect(JSON.stringify(synth('sandbox', undefined, 'https://sealed.example.in').toJSON())).toContain('"WEB_ORIGINS":"https://sealed.example.in"');
    });

    it('stays on the Free flat-rate plan: plan ACL from Parameter Store, no price class', () => {
        const dist = Object.values(t.findResources('AWS::CloudFront::Distribution'))[0] as any;
        const config = dist.Properties.DistributionConfig;
        expect(t.toJSON().Parameters[config.WebACLId.Ref].Default).toBe('/nalamdesk/sandbox/booking/web-acl-arn');
        expect(config.PriceClass).toBe('PriceClass_All');
    });

    it('can leave the ACL out for the one deploy before the plan is chosen', () => {
        const dist = Object.values(synth('sandbox', false).findResources('AWS::CloudFront::Distribution'))[0] as any;
        expect(dist.Properties.DistributionConfig.WebACLId).toBeUndefined();
    });

    it('keeps the site bucket private behind CloudFront', () => {
        t.hasResourceProperties('AWS::S3::Bucket', {
            PublicAccessBlockConfiguration: { BlockPublicAcls: true, BlockPublicPolicy: true, IgnorePublicAcls: true, RestrictPublicBuckets: true }
        });
        t.resourceCountIs('AWS::CloudFront::OriginAccessControl', 2);
    });

    it('caps the API at the minimum two environments behind IAM auth, with code pinned in the Core code bucket', () => {
        t.hasResourceProperties('AWS::Lambda::WebFunctionEndpoint', {
            AuthType: 'IamAuth',
            EndpointType: 'HomeRegion',
            ScalingConfig: { MaxEnvironments: 2 },
            ThrottleConfig: { RateLimit: 100 }
        });
        const revision = Object.values(t.findResources('AWS::Lambda::WebFunctionRevision'))[0] as any;
        const s3Object = revision.Properties.BuildConfig.CodeConfig.S3Object;
        expect(JSON.stringify(s3Object.Bucket)).toContain('SsmParameterValuenalamdesksandboxcorecodebucketname');
        expect(s3Object.VersionId).toBeDefined();
        expect(revision.Properties.BuildConfig.RuntimeConfig).toEqual({ Runtime: 'nodejs24.x' });
    });

    it('lets only its own distribution invoke the API', () => {
        t.hasResourceProperties('AWS::Lambda::ResourcePolicy', {
            PolicyDocument: Match.objectLike({
                Statement: [Match.objectLike({
                    Principal: { Service: 'cloudfront.amazonaws.com' },
                    Action: 'lambda:InvokeWebFunctionEndpoint',
                    Condition: { ArnLike: { 'aws:SourceArn': Match.anyValue() } }
                })]
            })
        });
        // The statement must name the endpoint, not just the function.
        const policies = Object.values(t.findResources('AWS::Lambda::ResourcePolicy'));
        expect(JSON.stringify(policies[0]!.Properties.PolicyDocument.Statement[0].Resource)).toContain('/endpoint/public');
    });

    it('serves the stage domain with the Core certificate and alias records', () => {
        t.hasResourceProperties('AWS::CloudFront::Distribution', {
            DistributionConfig: Match.objectLike({ Aliases: ['book-sandbox.example.in'] })
        });
        t.hasResourceProperties('AWS::Route53::RecordSet', { Name: 'book-sandbox.example.in.', Type: 'A' });
        t.hasResourceProperties('AWS::Route53::RecordSet', { Name: 'book-sandbox.example.in.', Type: 'AAAA' });
        synth('production').hasResourceProperties('AWS::CloudFront::Distribution', {
            DistributionConfig: Match.objectLike({ Aliases: ['book.example.in'] })
        });
    });

    it('signs API origin requests with a Lambda origin access control', () => {
        t.hasResourceProperties('AWS::CloudFront::OriginAccessControl', {
            OriginAccessControlConfig: Match.objectLike({ OriginAccessControlOriginType: 'lambda', SigningBehavior: 'always-amz-auth' })
        });
        const dist = Object.values(t.findResources('AWS::CloudFront::Distribution'))[0] as any;
        const apiOrigin = dist.Properties.DistributionConfig.Origins.find((o: any) => o.Id === 'booking-api');
        expect(apiOrigin.OriginAccessControlId).toBeDefined();
    });

    it('routes /api/* uncached and caches the public lists for 30 seconds', () => {
        const dist = Object.values(t.findResources('AWS::CloudFront::Distribution'))[0] as any;
        const behaviors = dist.Properties.DistributionConfig.CacheBehaviors as any[];
        expect(behaviors.map((b) => b.PathPattern)).toEqual(['/api/clinics', '/api/slots/*', '/api/directory/*', '/api/*']);
        expect(behaviors.every((b) => b.TargetOriginId === 'booking-api')).toBe(true);
        // Only managed cache policies: Free and Pro flat-rate plans refuse custom ones.
        expect(Object.keys(t.findResources('AWS::CloudFront::CachePolicy'))).toHaveLength(0);
    });

    it('sends a strict CSP and HSTS with every response, from a function the Free plan allows', () => {
        // Free and Pro flat-rate plans refuse custom response headers policies.
        expect(Object.keys(t.findResources('AWS::CloudFront::ResponseHeadersPolicy'))).toHaveLength(0);
        const dist = Object.values(t.findResources('AWS::CloudFront::Distribution'))[0] as any;
        const config = dist.Properties.DistributionConfig;
        for (const b of [config.DefaultCacheBehavior, ...config.CacheBehaviors]) {
            expect(b.FunctionAssociations.filter((f: any) => f.EventType === 'viewer-response')).toHaveLength(1);
        }
        const fn = Object.values(t.findResources('AWS::CloudFront::Function'))
            .map((r: any) => r.Properties.FunctionCode as string)
            .find((code) => code.includes('event.response'));
        expect(fn).toContain(JSON.stringify(SITE_CSP).slice(1, -1));
        expect(SITE_CSP).not.toContain('unsafe');
    });

    it('header function overrides origin headers with the full set', () => {
        const handler = new Function(`${headersFunction('production')}; return handler;`)();
        const out = handler({ response: { headers: { 'x-frame-options': { value: 'SAMEORIGIN' }, etag: { value: 'x' } } } });
        expect(out.headers['x-frame-options'].value).toBe('DENY');
        expect(out.headers.etag.value).toBe('x');
        for (const [name, value] of Object.entries(SECURITY_HEADERS)) expect(out.headers[name].value).toBe(value);
        expect(SECURITY_HEADERS['strict-transport-security']).toContain('max-age=31536000');
    });

    it('keeps every stage but production out of search engines', () => {
        expect(headersFor('sandbox')['x-robots-tag']).toBe('noindex, nofollow');
        expect(headersFor('production')).not.toHaveProperty('x-robots-tag');
        const deployed = Object.values(t.findResources('AWS::CloudFront::Function')).map((r: any) => r.Properties.FunctionCode as string);
        expect(deployed.join('')).toContain('noindex, nofollow');
    });

    it('puts a ceiling on what every table and index can bill', () => {
        const tables = Object.values(t.findResources('AWS::DynamoDB::Table')) as any[];
        expect(tables).toHaveLength(5);
        for (const table of tables) {
            const throughput = [table.Properties, ...(table.Properties.GlobalSecondaryIndexes ?? [])].map((p: any) => p.OnDemandThroughput);
            for (const { MaxReadRequestUnits, MaxWriteRequestUnits } of throughput) {
                expect(MaxReadRequestUnits).toBeLessThanOrEqual(100);
                expect(MaxWriteRequestUnits).toBeLessThanOrEqual(100);
            }
        }
    });

    it('expires booking status records with TTL and indexes the phone key', () => {
        t.hasResourceProperties('AWS::DynamoDB::Table', {
            TableName: Match.absent(),
            KeySchema: [{ AttributeName: 'id', KeyType: 'HASH' }],
            TimeToLiveSpecification: { AttributeName: 'ttl', Enabled: true },
            GlobalSecondaryIndexes: [Match.objectLike({ IndexName: 'byQueue' }), Match.objectLike({ IndexName: 'byArea' })]
        });
        t.hasResourceProperties('AWS::DynamoDB::Table', {
            KeySchema: [{ AttributeName: 'ref', KeyType: 'HASH' }],
            TimeToLiveSpecification: { AttributeName: 'ttl', Enabled: true },
            GlobalSecondaryIndexes: [Match.objectLike({ IndexName: 'byPhone' })]
        });
        t.hasResourceProperties('AWS::DynamoDB::Table', {
            KeySchema: [{ AttributeName: 'clinicId', KeyType: 'HASH' }, { AttributeName: 'slotId', KeyType: 'RANGE' }]
        });
    });

    it('lets the API read devices by ID and record nonces, from the Core tables', () => {
        const statements = Object.values(t.findResources('AWS::IAM::Policy'))
            .flatMap((policy: any) => policy.Properties.PolicyDocument.Statement);
        const get = statements.find((s: any) => s.Action === 'dynamodb:GetItem');
        const put = statements.find((s: any) => s.Action === 'dynamodb:PutItem' && JSON.stringify(s.Resource).includes('noncestablename'));
        expect(JSON.stringify(get.Resource)).toContain('devicestablename');
        expect(put).toBeDefined();
        t.hasResourceProperties('AWS::Lambda::WebFunctionRevision', {
            ServiceConfig: { EnvironmentVariables: { DEVICES_TABLE: { Ref: Match.stringLikeRegexp('devicestablename') }, NONCES_TABLE: { Ref: Match.stringLikeRegexp('noncestablename') } } }
        });
    });

    it('lets the API put and take back sealed requests in the mailbox and ring clinic doorbells, and nothing more', () => {
        const statements = Object.values(t.findResources('AWS::IAM::Policy'))
            .flatMap((policy: any) => policy.Properties.PolicyDocument.Statement);
        const on = (fragment: string) => statements.filter((s: any) => JSON.stringify(s.Resource ?? '').includes(fragment)).flatMap((s: any) => [s.Action].flat());
        expect(on('mailboxtablename')).toEqual(['dynamodb:PutItem', 'dynamodb:DeleteItem']);
        expect(on('/mailbox/*')).toEqual(['s3:PutObject']);
        const publish = statements.find((s: any) => s.Action === 'iot:Publish');
        expect(JSON.stringify(publish.Resource)).toContain(':topic/');
        t.hasResourceProperties('AWS::Lambda::WebFunctionRevision', {
            ServiceConfig: Match.objectLike({
                EnvironmentVariables: Match.objectLike({
                    MAILBOX_TABLE: Match.anyValue(), MAILBOX_BUCKET: Match.anyValue(), IOT_DATA_ENDPOINT: Match.anyValue(), DOORBELL_TOPIC_PREFIX: Match.anyValue()
                })
            })
        });
    });

    it('keeps login history, and sends no SMS until senders are registered (DLT)', () => {
        expect(JSON.stringify(t.findResources('AWS::IAM::Policy'))).not.toContain('sns:Publish');
        expect(JSON.stringify(t.findResources('AWS::Lambda::WebFunctionRevision'))).not.toContain('LOGIN_SMS');
        t.hasResourceProperties('AWS::DynamoDB::Table', { KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }, { AttributeName: 'sk', KeyType: 'RANGE' }], TimeToLiveSpecification: { AttributeName: 'ttl', Enabled: true } });
        t.hasResourceProperties('AWS::Lambda::WebFunctionRevision', {
            ServiceConfig: Match.objectLike({ EnvironmentVariables: Match.objectLike({ BOOKING_ACCOUNTS_TABLE: Match.anyValue() }) })
        });
    });

    it('gives the API role table and pepper-parameter access only', () => {
        const policies = JSON.stringify(t.findResources('AWS::IAM::Policy'));
        expect(policies).toContain('dynamodb:PutItem');
        expect(policies).toContain('ssm:GetParameter');
        expect(policies).toContain('parameter/nalamdesk/sandbox/booking/phone-pepper');
        expect(policies).toContain('parameter/nalamdesk/sandbox/booking/limits');
        expect(policies).toContain('parameter/nalamdesk/sandbox/booking/whatsapp');
        expect(policies).toContain('parameter/nalamdesk/sandbox/booking/google');
        expect(policies).toContain('social-messaging:SendWhatsAppMessage');
        expect(policies).toContain('kms:ViaService');
        expect(policies).not.toContain('"Action":"*"');
    });
});
