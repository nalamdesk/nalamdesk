import { Tags, type App, type Stack } from 'aws-cdk-lib';
import { BillingStack } from './billing-stack.js';
import { bundleBilling } from './bundle.js';
import { BillingCertificateStack } from './certificate-stack.js';
import { billingDomain, parseStage } from './contract.js';

/**
 * Adds billing's stacks to an app, from its context (cloud/app.ts and
 * app.ts). It needs Core and private backup on the same stage.
 */
export function addBilling(app: App, coreZoneId?: string): Stack[] {
    const stage = parseStage(app.node.tryGetContext('stage'));
    const zoneName: string | undefined = app.node.tryGetContext('zoneName') || undefined;
    const hostedZoneId: string | undefined = app.node.tryGetContext('hostedZoneId') || coreZoneId;
    if (!!zoneName !== !!hostedZoneId) throw new Error('Pass both -c zoneName and -c hostedZoneId, or neither.');
    const account = process.env.CDK_DEFAULT_ACCOUNT;

    const edge = zoneName && hostedZoneId
        ? new BillingCertificateStack(app, `NalamdeskBillingEdge-${stage}`, {
            env: { account, region: 'us-east-1' }, crossRegionReferences: true,
            zoneName, hostedZoneId, domainName: billingDomain(stage, zoneName)
        })
        : undefined;

    const billing = new BillingStack(app, `NalamdeskBilling-${stage}`, {
        env: { account, region: 'ap-south-1' },
        crossRegionReferences: true,
        stage,
        codeDir: bundleBilling(),
        planDefault: app.node.tryGetContext('planDefault'),
        zoneName,
        certificate: edge?.certificate
    });

    const stacks = edge ? [edge, billing] : [billing];
    for (const stack of stacks) {
        Tags.of(stack).add('project', 'nalamdesk');
        Tags.of(stack).add('stage', stage);
        Tags.of(stack).add('component', 'billing');
    }
    return stacks;
}
