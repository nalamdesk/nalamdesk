import { CfnOutput, Duration, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import * as s3 from 'aws-cdk-lib/aws-s3';
import type { Construct } from 'constructs';

/**
 * The clinics' off-site backups, apart from the host so they outlive it: a
 * host can be deleted and a new one restores its clinics from here. Backups
 * are the server's encrypted .ndbackup files and are kept until deleted.
 * Old versions of a file go after 7 days.
 */
export class ClinicBackupsStack extends Stack {
    readonly bucket: s3.Bucket;

    constructor(scope: Construct, id: string, props: StackProps) {
        super(scope, id, props);
        this.bucket = new s3.Bucket(this, 'Backups', {
            encryption: s3.BucketEncryption.S3_MANAGED,
            blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
            enforceSSL: true,
            versioned: true,
            removalPolicy: RemovalPolicy.RETAIN,
            lifecycleRules: [{ noncurrentVersionExpiration: Duration.days(7) }]
        });
        new CfnOutput(this, 'BackupBucket', { value: this.bucket.bucketName });
    }
}
