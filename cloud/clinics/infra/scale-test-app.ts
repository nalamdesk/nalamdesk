import { App, Tags } from 'aws-cdk-lib';
import { parseStage } from './contract.js';
import { ScaleTestStack } from './scale-test-stack.js';

// An app of its own, so that a run touches nothing else:
//   npx cdk deploy --app 'npx tsx infra/scale-test-app.ts' -c instanceId=i-... -c bucketName=<its bucket>
//     [-c phases="10:120 15:30"] [-c restoreClinic=demo-clinic]
const app = new App();
const context = (name: string): string | undefined => {
    const value = app.node.tryGetContext(name);
    return value === undefined ? undefined : String(value);
};
const stage = parseStage(context('stage') || undefined);
const instanceId = context('instanceId');
const bucketName = context('bucketName');
if (!instanceId || !bucketName) throw new Error('Pass -c instanceId=<the test host> -c bucketName=<its bucket>.');

new ScaleTestStack(app, `NalamdeskClinicsScaleTest-${stage}`, {
    env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: 'ap-south-1' },
    instanceId,
    bucketName,
    phases: context('phases') || '10:120 15:120 15:30',
    restoreClinic: context('restoreClinic') ?? 'demo-clinic',
    runId: context('runId')
});

Tags.of(app).add('project', 'nalamdesk');
Tags.of(app).add('component', 'clinics');
Tags.of(app).add('stage', stage);
