import * as fs from 'node:fs';
import { App, Tags } from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import { ClinicBackupsStack } from './backups-stack.js';
import { ClinicsStack } from './clinics-stack.js';
import { DemoEdgeStack } from './demo-edge-stack.js';
import { backupsStackName, clinicDomain, clinicParameters, demoEdgeStackName, parseStage, releasesStackName, stackName } from './contract.js';
import { ClinicReleasesStack } from './releases-stack.js';
import { parseReleases } from './releases.js';

// Deploy cloud/core first (it owns the DNS zone). Then:
//   npx cdk deploy -c zoneName=example.in [-c stage=production] [-c host=b]
//     [-c instanceType=t4g.small] [-c serverVersion=v0.0.20] [-c acmeEmail=ops@example.in]
//     [-c stopAt=2026-12-30T18:00:00Z [-c demoClinics=demo-clinic,demo-two]]   a short-lived test host
//     [-c availabilityZone=ap-south-1b]   when the default zone has no capacity
//     [-c publicDemo=demo]      a clinic anyone may try, at demo.<zone> behind CloudFront
//     [-c alertEmail=ops@example.in]   emailed when a clinic's upgrade is undone
//     [-c testClinics=our-clinic]   clinics here that are offered releases first
//     [-c signup=manual|auto [-c signupMaxClinics=10]]   the sign-up page, at signup.<domain>
//     [-c sourceRef=<commit>]   run the server image built from this commit
//     [-c serverImageArchive=<file>]  that image as a `docker save` file, for the host to load
//     [-c sealedImageArchive=<file>]  the sealed records trial at sealed.<domain> (sandbox test host only)
//     [-c amiId=ami-...]   pins the AMI; otherwise the latest Amazon Linux 2023 arm64, kept in cdk.context.json
const app = new App();
const context = (name: string): string | undefined => {
    const value = app.node.tryGetContext(name);
    return value === undefined || value === '' ? undefined : String(value);
};
const stage = parseStage(context('stage'));
const zoneName = context('zoneName');
if (!zoneName) throw new Error('Pass -c zoneName=<domain> (the same zone as cloud/core).');
const host = context('host') ?? 'a';
const dataVolume = context('dataVolumeGiB');
const amiId = context('amiId');

const env = { account: process.env.CDK_DEFAULT_ACCOUNT, region: 'ap-south-1' };
const stopAt = context('stopAt');
const backups = new ClinicBackupsStack(app, backupsStackName(stage, host), { env });

const publicDemo = context('publicDemo');
if (publicDemo && !/^[a-z][a-z0-9-]{1,40}$/.test(publicDemo)) throw new Error(`publicDemo must be a clinic id: "${publicDemo}"`);

const signup = context('signup');
if (signup && signup !== 'manual' && signup !== 'auto') throw new Error(`signup is manual or auto: "${signup}"`);
const signupMaxClinics = context('signupMaxClinics');

const releases = new ClinicReleasesStack(app, releasesStackName(stage, host), {
    env,
    bucket: backups.bucket,
    releases: parseReleases(fs.readFileSync(new URL('../releases.json', import.meta.url), 'utf8'))
});

const clinics = new ClinicsStack(app, stackName(stage, host), {
    env,
    backups: backups.bucket,
    test: stopAt ? { stopAt, demoClinics: context('demoClinics')?.split(','), proveUpgrades: context('proveUpgrades') === 'true' } : undefined,
    publicDemo,
    signup: signup ? { approval: signup as 'manual' | 'auto', maxClinics: signupMaxClinics ? Number(signupMaxClinics) : undefined } : undefined,
    sourceRef: context('sourceRef'),
    serverImageArchive: context('serverImageArchive'),
    sealedImageArchive: context('sealedImageArchive'),
    availabilityZone: context('availabilityZone'),
    clinicCpus: context('clinicCpus'),
    stage,
    zoneName,
    host,
    instanceType: context('instanceType'),
    dataVolumeGiB: dataVolume ? Number(dataVolume) : undefined,
    serverVersion: context('serverVersion'),
    clinicMemory: context('clinicMemory'),
    acmeEmail: context('acmeEmail'),
    alertEmail: context('alertEmail'),
    testClinics: context('testClinics')?.split(','),
    machineImage: amiId ? ec2.MachineImage.genericLinux({ 'ap-south-1': amiId }) : undefined
});

// A new host finds the offered releases already there.
clinics.addDependency(releases);

// Deploy it after the host has started the demo: it reads the secret the host made.
// The demo is the first host's, where the wildcard record points.
if (publicDemo && host === 'a') {
    new DemoEdgeStack(app, demoEdgeStackName(stage), {
        env: { account: env.account, region: 'us-east-1' },
        stage,
        domainName: `${publicDemo}.${zoneName}`,
        zoneName,
        originDomain: `${publicDemo}.${clinicDomain(stage, zoneName)}`,
        originSecretParameter: `${clinicParameters(stage)}/${publicDemo}/origin-secret`,
        parameterRegion: env.region,
        // Sign-up shares this distribution and its plan (host/nalamdesk-host, write_caddyfile).
        signupDomain: signup ? `signup.${clinicDomain(stage, zoneName)}` : undefined
    });
}

Tags.of(app).add('project', 'nalamdesk');
Tags.of(app).add('component', 'clinics');
Tags.of(app).add('stage', stage);
