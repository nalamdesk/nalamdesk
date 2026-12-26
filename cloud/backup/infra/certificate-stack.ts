import { Stack, type StackProps } from 'aws-cdk-lib';
import { Certificate, CertificateValidation, type ICertificate } from 'aws-cdk-lib/aws-certificatemanager';
import { HostedZone } from 'aws-cdk-lib/aws-route53';
import { CfnWebACL } from 'aws-cdk-lib/aws-wafv2';
import type { Construct } from 'constructs';

export interface CertificateStackProps extends StackProps {
    zoneName: string;
    hostedZoneId: string;
    domainName: string;
    /** Name of the web ACL for CloudFront's Free flat-rate plan; none when the stage is not on it. */
    webAclName?: string;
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
        if (props.webAclName) this.webAclArn = this.webAcl(props.webAclName).attrArn;
    }

    /**
     * The Free plan needs a web ACL and allows five rules in it. No rule reads
     * the body, so a large upload request is never refused.
     */
    private webAcl(name: string): CfnWebACL {
        const visible = (metricName: string) => ({ metricName, cloudWatchMetricsEnabled: true, sampledRequestsEnabled: false });
        return new CfnWebACL(this, 'WebAcl', {
            name,
            scope: 'CLOUDFRONT',
            defaultAction: { allow: {} },
            visibilityConfig: visible(name),
            rules: [
                {
                    name: 'rate-per-address',
                    priority: 0,
                    action: { block: {} },
                    statement: { rateBasedStatement: { limit: RATE_PER_IP, aggregateKeyType: 'IP' } },
                    visibilityConfig: visible(`${name}-rate`)
                },
                {
                    name: 'known-bad-addresses',
                    priority: 1,
                    overrideAction: { none: {} },
                    statement: { managedRuleGroupStatement: { vendorName: 'AWS', name: 'AWSManagedRulesAmazonIpReputationList' } },
                    visibilityConfig: visible(`${name}-reputation`)
                }
            ]
        });    }
}
