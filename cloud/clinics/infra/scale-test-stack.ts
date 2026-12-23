import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { BucketDeployment, Source } from 'aws-cdk-lib/aws-s3-deployment';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

const SCRIPTS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scale-test');

/** Phases as scale-test/run.sh reads them: busy clinics, then seconds between patients at each. */
const PHASES = /^\d{1,2}:\d{1,4}( \d{1,2}:\d{1,4})*$/;

export interface ScaleTestStackProps extends StackProps {
    /** The running test host. */
    instanceId: string;
    /** The host's bucket, which it may read under host/. */
    bucketName: string;
    phases: string;
    /** The demo clinic to restore from S3 with made-up records; empty skips that. */
    restoreClinic: string;
    /** Differs on every run, so that a stack left behind runs again. */
    runId?: string;
}

/**
 * Runs scale-test/run.sh once on the running test host, without changing the
 * host, its clinics or the public demo. Deployed to start a run and deleted
 * after it (.github/workflows/clinic-scale-test.yml).
 */
export class ScaleTestStack extends Stack {
    constructor(scope: Construct, id: string, props: ScaleTestStackProps) {
        super(scope, id, props);
        // They end up in a shell command.
        if (!/^i-[0-9a-f]{8,}$/.test(props.instanceId)) throw new Error('instanceId must be an EC2 instance id.');
        if (!PHASES.test(props.phases)) throw new Error(`phases must be like "10:120 15:30": "${props.phases}"`);
        if (props.restoreClinic && !/^[a-z0-9][a-z0-9-]{1,40}$/.test(props.restoreClinic)) throw new Error('restoreClinic is a clinic id.');

        const bucket = s3.Bucket.fromBucketName(this, 'Bucket', props.bucketName);
        const scripts = new BucketDeployment(this, 'Scripts', {
            sources: [Source.asset(SCRIPTS)],
            destinationBucket: bucket,
            destinationKeyPrefix: 'host/scale-test/',
            retainOnDelete: false,
            logGroup: new logs.LogGroup(this, 'Log', { retention: logs.RetentionDays.ONE_WEEK, removalPolicy: RemovalPolicy.DESTROY })
        });

        const run = new ssm.CfnAssociation(this, 'Run', {
            name: 'AWS-RunShellScript',
            associationName: `${this.stackName}-run`,
            targets: [{ key: 'InstanceIds', values: [props.instanceId] }],
            parameters: {
                commands: [
                    `# run ${(props.runId ?? '').replace(/\W/g, '')}`,
                    'set -eu',
                    'dir=$(mktemp -d /var/tmp/nalamdesk-scale.XXXXXX)',
                    `aws s3 cp --recursive --only-show-errors --region ${this.region} s3://${props.bucketName}/host/scale-test/ "$dir/"`,
                    `PHASES="${props.phases}" RESTORE_CLINIC="${props.restoreClinic}" bash "$dir/run.sh"`
                ],
                executionTimeout: ['3600']
            }
        });
        run.node.addDependency(scripts);
    }
}
