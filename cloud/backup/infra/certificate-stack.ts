import { Stack, type StackProps } from 'aws-cdk-lib';
import { Certificate, CertificateValidation, type ICertificate } from 'aws-cdk-lib/aws-certificatemanager';
import { HostedZone } from 'aws-cdk-lib/aws-route53';
import { CfnWebACL } from 'aws-cdk-lib/aws-wafv2';
import type { Construct } from 'constructs';

export interface CertificateStackProps extends StackProps {
    zoneName: string;
    hostedZoneId: string;
    domainName: string;
    /** Make the web ACL CloudFront's Free flat-rate plan needs. */
    freePlan?: boolean;
}

/** Requests one address may make in any five minutes. */
const RATE_PER_IP = 1000;

/** us-east-1: CloudFront takes certificates and web ACLs from nowhere else. */
export class BackupCertificateStack extends Stack {
    readonly certificate: ICertificate;
    readonly webAclArn?: string;

    constructor(scope: Construct, id: string, props: CertificateStackProps) {
        super(scope, id, props);
        const zone = HostedZone.fromHostedZoneAttributes(this, 'Zone', { hostedZoneId: props.hostedZoneId, zoneName: props.zoneName });
        this.certificate = new Certificate(this, 'Certificate', { domainName: props.domainName, validation: CertificateValidation.fromDns(zone) });
        if (!props.freePlan) return;

        const visible = (metricName: string) => ({ metricName, cloudWatchMetricsEnabled: true, sampledRequestsEnabled: false });
        this.webAclArn = new CfnWebACL(this, 'WebAcl', {
            scope: 'CLOUDFRONT',
            defaultAction: { allow: {} },
            visibilityConfig: visible('backup'),
            rules: [
                {
                    name: 'rate-per-address',
                    priority: 0,
                    action: { block: {} },
                    statement: { rateBasedStatement: { limit: RATE_PER_IP, aggregateKeyType: 'IP' } },
                    visibilityConfig: visible('backup-rate')
                },
                {
                    name: 'known-bad-addresses',
                    priority: 1,
                    overrideAction: { none: {} },
                    statement: { managedRuleGroupStatement: { vendorName: 'AWS', name: 'AWSManagedRulesAmazonIpReputationList' } },
                    visibilityConfig: visible('backup-reputation')
                }
            ]
        }).attrArn;
    }
}
