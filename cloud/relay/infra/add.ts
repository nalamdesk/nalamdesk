import { Tags, type App } from 'aws-cdk-lib';
import { bundleRelay } from './bundle.js';
import { parseStage } from './contract.js';
import { RelayStack } from './relay-stack.js';

/** Adds the relay stack to an app, from its context (cloud/app.ts and app.ts). */
export function addRelay(app: App): RelayStack {
    const stage = parseStage(app.node.tryGetContext('stage'));
    const zoneName = app.node.tryGetContext('zoneName');
    if (!zoneName) throw new Error('Pass -c zoneName=<domain> (the same zone as cloud/core).');

    const relay = new RelayStack(app, `NalamdeskRelay-${stage}`, {
        env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: 'ap-south-1' },
        stage,
        zoneName,
        codeDir: bundleRelay(),
        gatewayIssuer: app.node.tryGetContext('gatewayIssuer'),
        planDefault: app.node.tryGetContext('planDefault')
    });

    Tags.of(relay).add('project', 'nalamdesk');
    Tags.of(relay).add('stage', stage);
    return relay;
}
