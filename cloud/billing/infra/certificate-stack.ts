import { Stack, type StackProps } from 'aws-cdk-lib';
import { Certificate, CertificateValidation, type ICertificate } from 'aws-cdk-lib/aws-certificatemanager';
import { HostedZone } from 'aws-cdk-lib/aws-route53';
import type { Construct } from 'constructs';

export interface CertificateStackProps extends StackProps {
    zoneName: string;
    hostedZoneId: string;
    domainName: string;
}

/** us-east-1: CloudFront takes certificates from nowhere else. */
export class BillingCertificateStack extends Stack {
    readonly certificate: ICertificate;

    constructor(scope: Construct, id: string, props: CertificateStackProps) {
        super(scope, id, props);
        const zone = HostedZone.fromHostedZoneAttributes(this, 'Zone', { hostedZoneId: props.hostedZoneId, zoneName: props.zoneName });
        this.certificate = new Certificate(this, 'Certificate', { domainName: props.domainName, validation: CertificateValidation.fromDns(zone) });
    }
}
