import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as cdk from 'aws-cdk-lib';
import { BookingStack } from './booking-stack.js';
import { bundleApi } from './bundle.js';
import { parseStage, physicalName, stackTags } from './contract.js';

/** Adds the NalamBook stack to an app, from its context (cloud/app.ts and bin/app.ts). */
export function addBooking(app: cdk.App): BookingStack {
    const stage = parseStage(app.node.tryGetContext('stage'));
    const zoneName = app.node.tryGetContext('zoneName');
    if (!zoneName) throw new Error('Pass -c zoneName=<domain> (the same zone as cloud/core).');
    const here = path.dirname(fileURLToPath(import.meta.url));

    const booking = new BookingStack(app, physicalName(stage, 'booking', `NalamdeskBooking-${stage}`), {
        // Mumbai, so everything stays in India.
        env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: 'ap-south-1' },
        stage,
        zoneName,
        codeDir: bundleApi(),
        webOrigins: app.node.tryGetContext('webOrigins'),
        siteDir: app.node.tryGetContext('siteDir') ?? path.resolve(here, '../../web/dist'),
        onFlatRatePlan: String(app.node.tryGetContext('onFlatRatePlan') ?? 'true') !== 'false'
    });

    for (const [key, value] of Object.entries(stackTags(stage, 'booking'))) cdk.Tags.of(booking).add(key, value);
    if (stage === 'sandbox') cdk.Tags.of(booking).add('component', 'online-booking');
    return booking;
}
