import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { BackupStack } from '../infra/backup-stack.js';
import { BackupCertificateStack } from '../infra/certificate-stack.js';

function template(autoApprove = false) {
    const codeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nd-backup-code-'));
    fs.writeFileSync(path.join(codeDir, 'index.js'), '');
    const app = new cdk.App();
    return Template.fromStack(new BackupStack(app, 'Backup', { env: { region: 'ap-south-1', account: '123456789012' }, stage: 'sandbox', codeDir, autoApprove }));
}

describe('backup stack', () => {
    it('keeps older copies 30 days and never expires the newest', () => {
        template().hasResourceProperties('AWS::S3::Bucket', {
            VersioningConfiguration: { Status: 'Enabled' },
            PublicAccessBlockConfiguration: { BlockPublicAcls: true, BlockPublicPolicy: true, IgnorePublicAcls: true, RestrictPublicBuckets: true },
            LifecycleConfiguration: { Rules: [{ NoncurrentVersionExpiration: { NoncurrentDays: 30 }, AbortIncompleteMultipartUpload: { DaysAfterInitiation: 1 }, Status: 'Enabled' }] }
        });
    });

    it('gives the API no way to delete a copy', () => {
        const policies = JSON.stringify(template().findResources('AWS::IAM::Policy'));
        expect(policies).toContain('s3:PutObject');
        const apiActions = Object.entries(template().findResources('AWS::IAM::Policy'))
            .filter(([name]) => name.startsWith('ApiRole'))
            .flatMap(([, policy]) => policy.Properties.PolicyDocument.Statement.flatMap((s: any) => [s.Action].flat()));
        expect(apiActions.length).toBeGreaterThan(0);
        expect(apiActions.filter((action: string) => /delete|\*/i.test(action))).toEqual([]);
    });

    it('asks staff to approve clinics unless switched off', () => {
        const env = (t: Template) => Object.values(t.findResources('AWS::Lambda::WebFunctionRevision'))[0]!.Properties.ServiceConfig.EnvironmentVariables.BACKUP_AUTO_APPROVE;
        expect(env(template())).toBe('false');
        expect(env(template(true))).toBe('true');
    });
});

describe('backup stack and cloud plans (#403)', () => {
    it('only reads accounts, and leaves enforcement off unless asked', () => {
        const stack = template();
        const reads = Object.values(stack.findResources('AWS::IAM::Policy'))
            .flatMap((policy) => policy.Properties.PolicyDocument.Statement)
            .filter((s: any) => JSON.stringify(s.Resource).includes('accountstablename'));
        expect(reads.flatMap((s: any) => [s.Action].flat())).toEqual(['dynamodb:GetItem']);
        const env = Object.values(stack.findResources('AWS::Lambda::WebFunctionRevision'))[0]!.Properties.ServiceConfig.EnvironmentVariables;
        expect(env.PLAN_DEFAULT).toBe('legacy');
    });
});

describe('the free plan web ACL', () => {
    const edge = (freePlan: boolean) => new BackupCertificateStack(new cdk.App(), 'Edge', {
        env: { region: 'us-east-1', account: '123456789012' }, zoneName: 'example.in', hostedZoneId: 'Z1', domainName: 'backup.example.in', freePlan
    });

    it('is made only when the stage is on the plan', () => {
        Template.fromStack(edge(true)).hasResourceProperties('AWS::WAFv2::WebACL', { Scope: 'CLOUDFRONT' });
        Template.fromStack(edge(false)).resourceCountIs('AWS::WAFv2::WebACL', 0);
    });
});
