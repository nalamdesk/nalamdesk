import { CfnOutput, CfnResource, Stack, type StackProps } from 'aws-cdk-lib';
import type { Construct } from 'constructs';

export interface BackupPlanStackProps extends StackProps {
    distributionArn: string;
    webAclArn: string;
    hostedZoneArn: string;
}

/**
 * Puts the backup distribution on CloudFront's Free flat-rate plan, which never
 * charges for more traffic. In us-east-1, where the plan lives, and a stack of
 * its own because the distribution is made in Mumbai.
 */
export class BackupPlanStack extends Stack {
    constructor(scope: Construct, id: string, props: BackupPlanStackProps) {
        super(scope, id, props);
        const plan = new CfnResource(this, 'FreePlan', {
            type: 'AWS::PricingPlanManager::Subscription',
            properties: {
                PlanFamily: 'CloudFront',
                PlanTier: 'FREE',
                ResourceArns: [props.distributionArn, props.webAclArn, props.hostedZoneArn]
            }
        });
        new CfnOutput(this, 'PlanStatus', { value: plan.getAtt('Status').toString() });
    }
}
