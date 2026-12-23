import { App, Tags } from 'aws-cdk-lib';
import { BackupStack } from './backup-stack.js';
import { bundleBackup } from './bundle.js';
import { BackupCertificateStack } from './certificate-stack.js';
import { backupDomain, parseStage } from './contract.js';

// Deploy cloud/core first. Then:
//   cdk deploy --all [-c stage=production] [-c autoApprove=true]
//     [-c zoneName=example.in -c hostedZoneId=Z123]   for backup.<zone> instead of *.cloudfront.net
const app = new App();
const stage = parseStage(app.node.tryGetContext('stage'));
const zoneName: string | undefined = app.node.tryGetContext('zoneName') || undefined;
const hostedZoneId: string | undefined = app.node.tryGetContext('hostedZoneId') || undefined;
if (!!zoneName !== !!hostedZoneId) throw new Error('Pass both -c zoneName and -c hostedZoneId, or neither.');
const account = process.env.CDK_DEFAULT_ACCOUNT;

const certificate = zoneName && hostedZoneId
    ? new BackupCertificateStack(app, `NalamdeskBackupEdge-${stage}`, {
        env: { account, region: 'us-east-1' }, crossRegionReferences: true,
        zoneName, hostedZoneId, domainName: backupDomain(stage, zoneName)
    }).certificate
    : undefined;

new BackupStack(app, `NalamdeskBackup-${stage}`, {
    // Mumbai, so the copies stay in India.
    env: { account, region: 'ap-south-1' },
    crossRegionReferences: true,
    stage,
    codeDir: bundleBackup(),
    autoApprove: String(app.node.tryGetContext('autoApprove') ?? 'false') === 'true',
    zoneName,
    certificate
});

Tags.of(app).add('project', 'nalamdesk');
Tags.of(app).add('stage', stage);
Tags.of(app).add('component', 'private-backup');
