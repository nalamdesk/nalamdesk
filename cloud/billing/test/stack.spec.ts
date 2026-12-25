import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { BillingStack } from '../infra/billing-stack.js';

function template() {
    const codeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nd-billing-code-'));
    fs.writeFileSync(path.join(codeDir, 'index.js'), '');
    const app = new cdk.App();
    return Template.fromStack(new BillingStack(app, 'Billing', { env: { region: 'ap-south-1', account: '123456789012' }, stage: 'sandbox', codeDir }));
}

const statements = (stack: Template) => Object.entries(stack.findResources('AWS::IAM::Policy'))
    .filter(([name]) => name.startsWith('ApiRole'))
    .flatMap(([, policy]) => policy.Properties.PolicyDocument.Statement);

describe('billing stack', () => {
    it('can delete or scan nothing, and reads only its own secrets', () => {
        const actions = statements(template()).flatMap((s: any) => [s.Action].flat()) as string[];
        expect(actions).toContain('dynamodb:PutItem');
        expect(actions.filter((action) => /delete|scan|query|\*/i.test(action))).toEqual([]);
        const secrets = statements(template()).filter((s: any) => [s.Action].flat().includes('ssm:GetParameters'));
        expect(JSON.stringify(secrets)).toContain('parameter/nalamdesk/sandbox/billing/razorpay-key-secret');
        expect(JSON.stringify(secrets)).not.toContain('/relay/');
    });

    it('puts no key in the function\'s settings', () => {
        const env = Object.values(template().findResources('AWS::Lambda::WebFunctionRevision'))[0]!.Properties.ServiceConfig.EnvironmentVariables;
        expect(Object.keys(env).sort()).toEqual(['ACCOUNTS_TABLE', 'BACKUP_TABLE', 'DEVICES_TABLE', 'NODE_ENV', 'NONCES_TABLE', 'PLAN_DEFAULT', 'STAGE']);
    });

    it('asks for a request rate Lambda accepts', () => {
        const endpoint = Object.values(template().findResources('AWS::Lambda::WebFunctionEndpoint'))[0]!;
        const rate = endpoint.Properties.ThrottleConfig.RateLimit;
        expect(rate % 100).toBe(0);
        expect(rate).toBeLessThanOrEqual(1000);
    });

    it('alarms when a payment needs a person', () => {
        template().hasResourceProperties('AWS::CloudWatch::Alarm', { AlarmName: 'nalamdesk-sandbox-billing-review' });
    });
});
