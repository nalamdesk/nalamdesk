import { RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import * as logs from 'aws-cdk-lib/aws-logs';
import type * as s3 from 'aws-cdk-lib/aws-s3';
import { BucketDeployment, Source } from 'aws-cdk-lib/aws-s3-deployment';
import type { Construct } from 'constructs';
import type { Release } from './releases.js';

export interface ClinicReleasesStackProps extends StackProps {
    /** The host's bucket (ClinicBackupsStack). */
    bucket: s3.IBucket;
    releases: Release[];
}

/**
 * Puts the offered releases where the host reads them. A stack of its own, so
 * that offering or withdrawing a release never touches a server.
 */
export class ClinicReleasesStack extends Stack {
    constructor(scope: Construct, id: string, props: ClinicReleasesStackProps) {
        super(scope, id, props);
        new BucketDeployment(this, 'Releases', {
            sources: [Source.jsonData('releases.json', { releases: props.releases })],
            destinationBucket: props.bucket,
            destinationKeyPrefix: 'releases/',
            logGroup: new logs.LogGroup(this, 'Log', { retention: logs.RetentionDays.ONE_WEEK, removalPolicy: RemovalPolicy.DESTROY })
        });
    }
}
