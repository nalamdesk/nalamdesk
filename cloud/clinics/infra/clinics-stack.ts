import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CfnOutput, Duration, RemovalPolicy, Size, Stack, Tags, type StackProps } from 'aws-cdk-lib';
import * as dlm from 'aws-cdk-lib/aws-dlm';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';
import { ARecord, HostedZone, RecordTarget } from 'aws-cdk-lib/aws-route53';
import type * as s3 from 'aws-cdk-lib/aws-s3';
import { BucketDeployment, Source } from 'aws-cdk-lib/aws-s3-deployment';
import { Asset } from 'aws-cdk-lib/aws-s3-assets';
import * as sns from 'aws-cdk-lib/aws-sns';
import { EmailSubscription } from 'aws-cdk-lib/aws-sns-subscriptions';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { StringParameter } from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';
import { clinicDomain, clinicParameters, coreParam, type Stage } from './contract.js';

/**
 * Hosted NalamDesk (docs/architecture/clinic-hosting.md): one small arm64
 * EC2 server in ap-south-1 running a nalamdesk-server container per clinic
 * behind Caddy. Clinic data sits on its own EBS volume with daily snapshots;
 * vault keys sit in Parameter Store; backups are copied to S3 hourly.
 *
 * `test` makes a short-lived host: no Elastic IP, data volume or snapshots,
 * and it backs up and terminates itself at `test.stopAt`.
 *
 * Cheap by construction: no NAT, no load balancer, no customer-managed KMS
 * key. One host is a cell of clinics; add another host (`-c host=b`) for more.
 */
export interface ClinicsStackProps extends StackProps {
    stage: Stage;
    zoneName: string;
    /** A second host in the same stage gets its own name; the first is "a". */
    host?: string;
    instanceType?: string;
    dataVolumeGiB?: number;
    /** ghcr.io/nalamdesk/nalamdesk-server tag. */
    serverVersion?: string;
    /** Memory cap per clinic container, in Docker's format. */
    clinicMemory?: string;
    /** vCPUs one clinic may use (the host has 2 on every t4g size). */
    clinicCpus?: string;
    /** Disk one clinic may fill, as `truncate -s` reads it. */
    clinicDisk?: string;
    /** Defaults to <region>a. */
    availabilityZone?: string;
    /** Let's Encrypt account email (optional). */
    acmeEmail?: string;
    /** Clinics on this host that are offered a release before everyone (ours, for testing). */
    testClinics?: string[];
    /** Told when a clinic's upgrade is undone. AWS asks it to confirm once. */
    alertEmail?: string;
    /** Where backups and the host scripts go (ClinicBackupsStack). */
    backups: s3.IBucket;
    /** A short-lived test host. */
    test?: {
        /** UTC, e.g. 2026-12-30T18:00:00Z: final backup, then the machine terminates. */
        stopAt: string;
        /** Clinics the host creates (or restores) by itself. */
        demoClinics?: string[];
        /** After each deploy, try the upgrade cases on the demo clinics. */
        proveUpgrades?: boolean;
    };
    /** A clinic anyone may try, served only through DemoEdgeStack's CloudFront distribution. */
    publicDemo?: string;
    /**
     * The sign-up page at signup.<domain>: `manual` waits for staff to approve
     * each request, `auto` sets a clinic up at once. First host only.
     */
    signup?: { approval: 'manual' | 'auto'; maxClinics?: number };
    /** Run the server image built from this commit, instead of serverVersion. */
    sourceRef?: string;
    /**
     * That image as a `docker save` file. A test build is published to no
     * registry: the host loads it from the account's private asset bucket.
     */
    serverImageArchive?: string;
    /**
     * The sealed records service's image as a `docker save` file: runs it at
     * sealed.<domain>, for a trial with made-up data. A sandbox test host only.
     */
    sealedImageArchive?: string;
    /** Pin an AMI; defaults to the latest Amazon Linux 2023 arm64, looked up once and kept in cdk.context.json. */
    machineImage?: ec2.IMachineImage;
}

const HOST_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'host');
const HOST_ID = /^[a-z][a-z0-9]{0,9}$/;

export class ClinicsStack extends Stack {
    private readonly zone: string;

    constructor(scope: Construct, id: string, props: ClinicsStackProps) {
        super(scope, id, props);
        this.zone = props.availabilityZone ?? `${this.region}a`;
        const { stage } = props;
        const host = props.host ?? 'a';
        if (!HOST_ID.test(host)) throw new Error(`host must be lowercase letters and digits, starting with a letter: "${host}"`);
        const domain = clinicDomain(stage, props.zoneName);
        const { test } = props;
        if (test && Number.isNaN(Date.parse(test.stopAt))) throw new Error(`stopAt must be a UTC time: "${test.stopAt}"`);

        // One public subnet, no NAT gateway.
        const vpc = new ec2.Vpc(this, 'Vpc', {
            availabilityZones: [this.zone],
            natGateways: 0,
            subnetConfiguration: [{ name: 'public', subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 }]
        });
        const az = vpc.publicSubnets[0]!.availabilityZone;

        const securityGroup = new ec2.SecurityGroup(this, 'Web', {
            vpc,
            description: 'HTTPS for clinics (80 only for certificates and redirects). No SSH: operators use Session Manager.',
            allowAllOutbound: true
        });
        securityGroup.addIngressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(443), 'HTTPS');
        securityGroup.addIngressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(80), 'ACME and redirect to HTTPS');

        const bucket = props.backups;

        // A test host keeps everything on its root disk, which goes with the machine;
        // what must survive is in the backups bucket and Parameter Store.
        const snapshotTag = `nalamdesk-clinics-${stage}-${host}`;
        const dataVolume = test ? undefined : new ec2.Volume(this, 'Data', {
            availabilityZone: az,
            size: Size.gibibytes(props.dataVolumeGiB ?? 20),
            volumeType: ec2.EbsDeviceVolumeType.GP3,
            encrypted: true,
            removalPolicy: RemovalPolicy.SNAPSHOT
        });
        if (dataVolume) Tags.of(dataVolume).add('nalamdesk:snapshot', snapshotTag);

        const role = new iam.Role(this, 'HostRole', {
            assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
            description: 'NalamDesk clinic host: Session Manager, clinic vault keys and backups',
            managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonSSMManagedInstanceCore')]
        });
        const params = `arn:${this.partition}:ssm:${this.region}:${this.account}:parameter${clinicParameters(stage)}/*`;
        // Put without overwrite is enforced by the host script; the role never deletes.
        role.addToPolicy(new iam.PolicyStatement({ actions: ['ssm:GetParameter', 'ssm:PutParameter'], resources: [params] }));
        role.addToPolicy(new iam.PolicyStatement({
            actions: ['kms:Decrypt', 'kms:Encrypt', 'kms:GenerateDataKey'],
            resources: ['*'],
            conditions: { StringEquals: { 'kms:ViaService': `ssm.${this.region}.amazonaws.com` } }
        }));
        bucket.grantPut(role, 'clinics/*');
        bucket.grantRead(role, 'clinics/*');
        bucket.grantRead(role, 'host/*');
        bucket.grantRead(role, 'releases/*');
        role.addToPolicy(new iam.PolicyStatement({ actions: ['s3:ListBucket'], resources: [bucket.bucketArn] }));

        // Upgrade failures. Encryption would need a key that costs money, and
        // a message holds only the host, the clinic's id and version numbers.
        const alerts = new sns.Topic(this, 'Alerts', { displayName: `NalamDesk ${stage} clinic alerts` });
        alerts.grantPublish(role);
        if (props.alertEmail) alerts.addSubscription(new EmailSubscription(props.alertEmail));

        if (props.sourceRef && !/^[0-9a-f]{40}$/.test(props.sourceRef)) throw new Error('sourceRef must be a full commit id.');
        const serverImage = props.sourceRef
            ? `ghcr.io/nalamdesk/nalamdesk-server:commit-${props.sourceRef}`
            : `ghcr.io/nalamdesk/nalamdesk-server:${props.serverVersion ?? 'latest'}`;
        const { signup } = props;
        // signup.<domain> is under the wildcard record, which points at the first host.
        if (signup && host !== 'a') throw new Error('The sign-up page is on the first host.');
        const maxClinics = signup?.maxClinics ?? 10;
        if (!Number.isInteger(maxClinics) || maxClinics < 1) throw new Error(`maxClinics must be a whole number: "${maxClinics}"`);
        const testClinics = props.testClinics ?? [];
        if (testClinics.some((id) => !/^[a-z0-9][a-z0-9-]{1,40}$/.test(id))) throw new Error('testClinics are clinic ids.');
        if (props.serverImageArchive && !props.sourceRef) throw new Error('serverImageArchive is the image of a sourceRef.');
        const archive = props.serverImageArchive ? new Asset(this, 'ServerImage', { path: props.serverImageArchive }) : undefined;
        archive?.grantRead(role);
        // Not reviewed yet, so it can only be a trial (docs/architecture/clinic-hosting.md).
        if (props.sealedImageArchive && !(stage === 'sandbox' && test && props.sourceRef && host === 'a')) {
            throw new Error('Sealed records are a trial with made-up data: only on the first sandbox test host, from a commit.');
        }
        const sealed = props.sealedImageArchive ? new Asset(this, 'SealedImage', { path: props.sealedImageArchive }) : undefined;
        let sealedStore: iam.Role | undefined;
        if (sealed) {
            sealed.grantRead(role);
            // The service takes this role to write each save to S3: the sealed
            // copy and nothing else, unlike the host's role, which reaches the
            // clinics' keys.
            sealedStore = new iam.Role(this, 'SealedStoreRole', {
                assumedBy: new iam.ArnPrincipal(role.roleArn),
                description: 'NalamDesk sealed records: its copy in S3'
            });
            sealedStore.addToPolicy(new iam.PolicyStatement({
                actions: ['s3:PutObject', 's3:GetObject', 's3:DeleteObject'],
                resources: [bucket.arnForObjects('sealed/*')]
            }));
            sealedStore.grantAssumeRole(role);
            bucket.grantPut(role, 'sealed/*');
            bucket.grantRead(role, 'sealed/*');
            // To remove a clinic that leaves. Versions stay 7 days, and the
            // role cannot remove those: named in full, since `DeleteObject*`
            // (what grantDelete gives) would take versions too.
            role.addToPolicy(new iam.PolicyStatement({ actions: ['s3:DeleteObject'], resources: [bucket.arnForObjects('sealed/*')] }));
        }
        const hostEnv = [
            `STAGE=${stage}`,
            `HOST_NAME=${host}`,
            `CLINIC_DOMAIN=${domain}`,
            `BACKUP_BUCKET=${bucket.bucketName}`,
            `DATA_VOLUME_ID=${dataVolume?.volumeId ?? ''}`,
            `SOURCE_REF=${props.sourceRef ?? ''}`,
            // As systemd reads it: 2026-12-30 18:00:00 UTC.
            `STOP_AT="${test ? new Date(test.stopAt).toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' UTC') : ''}"`,
            `DEMO_CLINICS="${(test?.demoClinics ?? []).join(' ')}"`,
            `PUBLIC_DEMO=${props.publicDemo ?? ''}`,
            `SIGNUP=${signup ? '1' : ''}`,
            `SIGNUP_APPROVAL=${signup?.approval ?? 'manual'}`,
            `SIGNUP_MAX_CLINICS=${maxClinics}`,
            `TEST_CLINICS="${testClinics.join(' ')}"`,
            `SERVER_IMAGE=${serverImage}`,
            `SERVER_IMAGE_ARCHIVE=${archive?.s3ObjectUrl ?? ''}`,
            `SEALED=${sealed ? '1' : ''}`,
            `SEALED_IMAGE=${sealed ? `nalamdesk-sealed:commit-${props.sourceRef}` : ''}`,
            `SEALED_IMAGE_ARCHIVE=${sealed?.s3ObjectUrl ?? ''}`,
            `SEALED_STORE_ROLE=${sealedStore?.roleArn ?? ''}`,
            // Mail too large for the relay's answer comes from here, which the pages must be let call.
            `SEALED_MAILBOX_URL=${sealed ? `https://${StringParameter.valueForStringParameter(this, coreParam(stage, 'mailbox-bucket-name'))}.s3.${this.region}.amazonaws.com` : ''}`,
            // From host/caddy.Dockerfile; deploy-clinics.yml publishes it under this tag.
            'CADDY_IMAGE=ghcr.io/nalamdesk/nalamdesk-caddy:2.11-ratelimit-0.1.0',
            `CLINIC_DISK=${props.clinicDisk ?? '2G'}`,
            'DATA_ROOT=/srv/nalamdesk',
            `CLINIC_MEMORY=${props.clinicMemory ?? '512m'}`,
            `CLINIC_CPUS=${props.clinicCpus ?? '0.35'}`,
            `ACME_EMAIL=${props.acmeEmail ?? ''}`,
            `ALERT_TOPIC_ARN=${alerts.topicArn}`,
            `AWS_DEFAULT_REGION=${this.region}`,
            ''
        ].join('\n');
        // At a fixed prefix, so the user data (and so the instance) never changes when the scripts do.
        const hostFiles = new BucketDeployment(this, 'HostFiles', {
            sources: [Source.asset(HOST_DIR), Source.data('host.env', hostEnv)],
            destinationBucket: bucket,
            destinationKeyPrefix: 'host/',
            retainOnDelete: !test,
            // So deleting a test host leaves no log group behind.
            logGroup: test ? new logs.LogGroup(this, 'HostFilesLog', { retention: logs.RetentionDays.ONE_WEEK, removalPolicy: RemovalPolicy.DESTROY }) : undefined
        });

        const userData = ec2.UserData.forLinux();
        userData.addCommands(
            'set -euo pipefail',
            'mkdir -p /tmp/nalamdesk-host',
            `aws s3 cp --recursive --region ${this.region} s3://${bucket.bucketName}/host/ /tmp/nalamdesk-host/`,
            'bash /tmp/nalamdesk-host/install.sh'
        );

        const instance = new ec2.Instance(this, 'Host', {
            vpc,
            vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
            availabilityZone: az,
            instanceType: new ec2.InstanceType(props.instanceType ?? 't4g.micro'),
            machineImage: props.machineImage ?? ec2.MachineImage.latestAmazonLinux2023({ cpuType: ec2.AmazonLinuxCpuType.ARM_64, cachedInContext: !test }),
            // Never pay for surplus CPU credits.
            creditSpecification: ec2.CpuCredits.STANDARD,
            instanceInitiatedShutdownBehavior: test ? ec2.InstanceInitiatedShutdownBehavior.TERMINATE : undefined,
            securityGroup,
            role,
            userData,
            userDataCausesReplacement: false,
            requireImdsv2: true,
            blockDevices: [{ deviceName: '/dev/xvda', volume: ec2.BlockDeviceVolume.ebs(test ? 30 : 16, { volumeType: ec2.EbsDeviceVolumeType.GP3, encrypted: true }) }]
        });
        // On delete the instance goes first, while its network and the scripts are
        // still there for the final backup.
        instance.node.addDependency(hostFiles, vpc);
        let publicIp = instance.instancePublicIp;
        if (dataVolume) {
            new ec2.CfnVolumeAttachment(this, 'DataAttachment', {
                instanceId: instance.instanceId,
                volumeId: dataVolume.volumeId,
                device: '/dev/sdf'
            });
            const address = new ec2.CfnEIP(this, 'Address', { domain: 'vpc' });
            new ec2.CfnEIPAssociation(this, 'AddressAssociation', { allocationId: address.attrAllocationId, instanceId: instance.instanceId });
            publicIp = address.attrPublicIp;
        }

        if (test) this.applyHostFiles(stage, instance, bucket, props.sourceRef, !!test.proveUpgrades).node.addDependency(hostFiles, role);
        else this.snapshotDaily(stage, host, snapshotTag);

        // *.<domain> points at the first host. Clinics on any other host get their
        // own record from `npm run clinic -- add`, which wins over the wildcard.
        if (host === 'a') {
            const zone = HostedZone.fromHostedZoneAttributes(this, 'Zone', {
                hostedZoneId: StringParameter.valueForStringParameter(this, coreParam(stage, 'hosted-zone-id')),
                zoneName: props.zoneName
            });
            new ARecord(this, 'ClinicsA', {
                zone,
                recordName: `*.${domain}`,
                target: RecordTarget.fromIpAddresses(publicIp),
                ttl: Duration.minutes(5)
            });
        }

        new CfnOutput(this, 'InstanceId', { value: instance.instanceId });
        new CfnOutput(this, 'PublicIp', { value: publicIp });
        new CfnOutput(this, 'AvailabilityZone', { value: this.zone });
        new CfnOutput(this, 'ClinicDomain', { value: domain, description: 'A clinic is https://<clinic>.<this>' });
        new CfnOutput(this, 'BackupBucket', { value: bucket.bucketName });
        if (signup) new CfnOutput(this, 'SignupUrl', { value: `https://signup.${domain}` });
        if (sealed) new CfnOutput(this, 'SealedUrl', { value: `https://sealed.${domain}/app.html` });
    }

    /**
     * The user data never changes, so a deploy alone leaves a running server on
     * its old scripts. A test host applies them after each deploy, in place. A
     * host that stays does so only when an operator asks (`update-host`).
     */
    private applyHostFiles(stage: Stage, instance: ec2.Instance, bucket: s3.IBucket, sourceRef: string | undefined, prove: boolean): ssm.CfnAssociation {
        const association = new ssm.CfnAssociation(this, 'ApplyHostFiles', {
            name: 'AWS-RunShellScript',
            associationName: `nalamdesk-${stage}-apply-host-files`,
            targets: [{ key: 'InstanceIds', values: [instance.instanceId] }],
            parameters: {
                commands: [
                    // Changes with each commit, which is what makes it run again.
                    `# deploy ${sourceRef ?? 'release'}`,
                    'set -eu',
                    // A new server is still running its first boot.
                    'cloud-init status --wait >/dev/null 2>&1 || true',
                    'dir=$(mktemp -d /var/tmp/nalamdesk-host.XXXXXX)',
                    `aws s3 cp --recursive --only-show-errors --region ${this.region} s3://${bucket.bucketName}/host/ "$dir/"`,
                    `bash "$dir/apply.sh"${prove ? ' --prove' : ''}`
                ],
                executionTimeout: ['3600']
            }
        });
        new CfnOutput(this, 'ApplyAssociationId', { value: association.attrAssociationId });
        return association;
    }

    /** Daily snapshots of the data volume, kept 7 days. */
    private snapshotDaily(stage: Stage, host: string, snapshotTag: string): void {
        const dlmRole = new iam.Role(this, 'SnapshotRole', {
            assumedBy: new iam.ServicePrincipal('dlm.amazonaws.com'),
            managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSDataLifecycleManagerServiceRole')]
        });
        new dlm.CfnLifecyclePolicy(this, 'Snapshots', {
            description: `NalamDesk clinic data ${stage} ${host} daily kept 7 days`,
            state: 'ENABLED',
            executionRoleArn: dlmRole.roleArn,
            policyDetails: {
                resourceTypes: ['VOLUME'],
                targetTags: [{ key: 'nalamdesk:snapshot', value: snapshotTag }],
                schedules: [{
                    name: 'daily',
                    createRule: { interval: 24, intervalUnit: 'HOURS', times: ['20:30'] },
                    retainRule: { count: 7 },
                    copyTags: true
                }]
            }
        });
    }

    /** The one zone this host uses, so synth needs no AWS lookup. */
    override get availabilityZones(): string[] {
        return [this.zone ?? `${this.region}a`];
    }
}
