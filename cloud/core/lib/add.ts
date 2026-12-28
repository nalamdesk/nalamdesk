import { Tags, type App } from 'aws-cdk-lib';
import { parseStage, physicalName, stackTags, stageDomain } from './contract.js';
import { CoreEdgeStack } from './edge-stack.js';
import { CoreStack } from './core-stack.js';

/** Adds Core's two stacks to an app, from its context (cloud/app.ts and bin/core.ts). */
export function addCore(app: App): { edge: CoreEdgeStack; core: CoreStack } {
    const stage = parseStage(app.node.tryGetContext('stage'));
    const zoneName = app.node.tryGetContext('zoneName');
    const budgetEmail = app.node.tryGetContext('budgetEmail');
    if (!zoneName || !budgetEmail) {
        throw new Error('Pass -c zoneName=<domain> and -c budgetEmail=<address>.');
    }
    const account = process.env.CDK_DEFAULT_ACCOUNT;
    const bridgeDomain = stageDomain(stage, 'abdm', zoneName);
    const bookingDomain = stageDomain(stage, 'book', zoneName);

    const edge = new CoreEdgeStack(app, physicalName(stage, 'core-edge', `NalamdeskCoreEdge-${stage}`), {
        env: { account, region: 'us-east-1' },
        crossRegionReferences: true,
        zoneName,
        hostedZoneId: app.node.tryGetContext('hostedZoneId'),
        bridgeDomain,
        bookingDomain
    });

    const core = new CoreStack(app, physicalName(stage, 'core', `NalamdeskCore-${stage}`), {
        env: { account, region: 'ap-south-1' },
        crossRegionReferences: true,
        stage,
        zone: edge.zone,
        bridgeDomain,
        bridgeCertificate: edge.bridgeCertificate,
        bookingDomain,
        bookingCertificate: edge.bookingCertificate,
        budgetEmail,
        opsDomainPrefix: app.node.tryGetContext('opsDomainPrefix'),
        webOrigins: app.node.tryGetContext('webOrigins')
    });

    for (const stack of [edge, core]) {
        for (const [key, value] of Object.entries(stackTags(stage, 'core'))) Tags.of(stack).add(key, value);
    }
    return { edge, core };
}
