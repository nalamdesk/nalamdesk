import { Tags, type App, type Stack } from 'aws-cdk-lib';
import { BackupStack } from './backup-stack.js';
import { bundleBackup } from './bundle.js';
import { BackupCertificateStack } from './certificate-stack.js';
import { backupDomain, parseStage, physicalName, stackTags } from './contract.js';

/**
 * Adds private backup's stacks to an app, from its context (cloud/app.ts and
 * app.ts). `coreZoneId` is the zone Core made, for when none is passed.
 */
export function addBackup(app: App, coreZoneId?: string): Stack[] {
    const stage = parseStage(app.node.tryGetContext('stage'));
    const zoneName: string | undefined = app.node.tryGetContext('zoneName') || undefined;
    const hostedZoneId: string | undefined = app.node.tryGetContext('hostedZoneId') || coreZoneId;
    if (!!zoneName !== !!hostedZoneId) throw new Error('Pass both -c zoneName and -c hostedZoneId, or neither.');
    const account = process.env.CDK_DEFAULT_ACCOUNT;

    const edge = zoneName && hostedZoneId
        ? new BackupCertificateStack(app, physicalName(stage, 'backup-edge', `NalamdeskBackupEdge-${stage}`), {
            env: { account, region: 'us-east-1' }, crossRegionReferences: true,
            zoneName, hostedZoneId, domainName: backupDomain(stage, zoneName),
            // Production only: an account has three Free plans, and the test account uses all of them.
            freePlan: stage === 'production'
        })
        : undefined;

    const backup = new BackupStack(app, physicalName(stage, 'backup', `NalamdeskBackup-${stage}`), {
        // Mumbai, so the copies stay in India.
        env: { account, region: 'ap-south-1' },
        crossRegionReferences: true,
        stage,
        codeDir: bundleBackup(),
        autoApprove: String(app.node.tryGetContext('autoApprove') ?? 'false') === 'true',
        planDefault: app.node.tryGetContext('planDefault'),
        zoneName,
        certificate: edge?.certificate,
        webAclArn: edge?.webAclArn
    });

    const stacks = edge ? [edge, backup] : [backup];
    for (const stack of stacks) {
        for (const [key, value] of Object.entries(stackTags(stage, 'backup'))) Tags.of(stack).add(key, value);
        Tags.of(stack).add('component', 'private-backup');
    }
    return stacks;
}
