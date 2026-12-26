import { App, type Stack } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { addBackup } from '../infra/add.js';

function stacks(stage: 'sandbox' | 'production') {
    const app = new App({ context: { stage, zoneName: 'example.in', hostedZoneId: 'Z123' } });
    const found = Object.fromEntries(addBackup(app).map((stack: Stack) => [stack.stackName, stack]));
    return (name: string) => (found[name] ? Template.fromStack(found[name]) : undefined);
}

describe('CloudFront Free plan', () => {
    it('puts the production distribution, its web ACL and the zone on it', () => {
        const template = stacks('production');
        template('nalamdesk-prod-backup-edge')!.hasResourceProperties('AWS::WAFv2::WebACL', { Name: 'nalamdesk-prod-backup-web-acl', Scope: 'CLOUDFRONT' });
        template('nalamdesk-prod-backup')!.hasResourceProperties('AWS::CloudFront::Distribution', { DistributionConfig: Match.objectLike({ WebACLId: Match.anyValue() }) });
        const plan = Object.values(template('nalamdesk-prod-backup-plan')!.findResources('AWS::PricingPlanManager::Subscription'));
        expect(plan).toHaveLength(1);
        expect(plan[0]!.Properties.PlanTier).toBe('FREE');
        expect(plan[0]!.Properties.ResourceArns).toContain('arn:aws:route53:::hostedzone/Z123');
    });

    it('leaves the sandbox off it', () => {
        const template = stacks('sandbox');
        template('NalamdeskBackupEdge-sandbox')!.resourceCountIs('AWS::WAFv2::WebACL', 0);
        expect(template('NalamdeskBackupPlan-sandbox')).toBeUndefined();
    });
});
