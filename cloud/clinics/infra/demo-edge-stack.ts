import { CfnOutput, CfnResource, Stack, type StackProps } from 'aws-cdk-lib';
import { Certificate, CertificateValidation } from 'aws-cdk-lib/aws-certificatemanager';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import { HttpOrigin } from 'aws-cdk-lib/aws-cloudfront-origins';
import { AaaaRecord, ARecord, HostedZone, RecordTarget } from 'aws-cdk-lib/aws-route53';
import { CloudFrontTarget } from 'aws-cdk-lib/aws-route53-targets';
import { CfnWebACL } from 'aws-cdk-lib/aws-wafv2';
import { AwsCustomResource, AwsCustomResourcePolicy, PhysicalResourceId } from 'aws-cdk-lib/custom-resources';
import type { Construct } from 'constructs';
import { coreParam, type Stage } from './contract.js';

/**
 * The public demo clinic's front door: CloudFront on its Free flat-rate plan,
 * which never charges for more traffic, so nobody can run up a bill by
 * downloading from the demo. The host's Caddy refuses anyone who does not come
 * through here. In us-east-1, where CloudFront's certificate, web ACL and plan
 * live; the plan is part of the stack, so the distribution never exists without it.
 *
 * With `signupDomain`, the sign-up page is behind the same distribution: an AWS
 * account has only three Free plans, and one plan covers one distribution. Both
 * names reach the host as the demo's, so a function says which was asked for.
 */
export interface DemoEdgeStackProps extends StackProps {
    stage: Stage;
    /** The public name, such as demo.example.in, in `zoneName`. */
    domainName: string;
    zoneName: string;
    /** The host's name for the demo clinic. */
    originDomain: string;
    /** Parameter the host keeps the header secret in, and its region. */
    originSecretParameter: string;
    parameterRegion: string;
    /** The sign-up page's public name, such as signup.clinics.example.in, in `zoneName`. */
    signupDomain?: string;
}

/** Requests one address may make in any five minutes. */
const RATE_PER_IP = 1000;
/** The same for sign-up, whose pages load nothing and refresh now and then. */
const SIGNUP_RATE_PER_IP = 300;

/**
 * Runs on every request before it goes on. Both headers are set whatever the
 * visitor sent. Scripts and styles are cached by their path alone, so sign-up,
 * which has none, is kept away from the demo's.
 */
export const siteFunctionCode = (signupDomain: string) => `function handler(event) {
    var request = event.request;
    var signup = request.headers.host.value.toLowerCase() === ${JSON.stringify(signupDomain)};
    if (signup && /\\.(js|css)$/.test(request.uri)) return { statusCode: 404 };
    request.headers['x-nalamdesk-site'] = { value: signup ? 'signup' : 'demo' };
    request.headers['x-nalamdesk-viewer'] = { value: event.viewer.ip };
    return request;
}`;

export class DemoEdgeStack extends Stack {
    constructor(scope: Construct, id: string, props: DemoEdgeStackProps) {
        super(scope, id, props);

        const zone = HostedZone.fromHostedZoneAttributes(this, 'Zone', {
            hostedZoneId: this.parameter('ZoneId', coreParam(props.stage, 'hosted-zone-id'), props.parameterRegion),
            zoneName: props.zoneName
        });
        const { signupDomain } = props;
        const certificate = new Certificate(this, 'Certificate', {
            domainName: props.domainName,
            subjectAlternativeNames: signupDomain ? [signupDomain] : undefined,
            validation: CertificateValidation.fromDns(zone)
        });

        const visible = (metricName: string) => ({ metricName, cloudWatchMetricsEnabled: true, sampledRequestsEnabled: false });
        // The Free plan needs a web ACL and allows five rules in it.
        const webAcl = new CfnWebACL(this, 'WebAcl', {
            scope: 'CLOUDFRONT',
            defaultAction: { allow: {} },
            visibilityConfig: visible('demo'),
            rules: [
                {
                    name: 'rate-per-address',
                    priority: 0,
                    action: { block: {} },
                    statement: { rateBasedStatement: { limit: RATE_PER_IP, aggregateKeyType: 'IP' } },
                    visibilityConfig: visible('demo-rate')
                },
                {
                    name: 'known-bad-addresses',
                    priority: 1,
                    overrideAction: { none: {} },
                    statement: { managedRuleGroupStatement: { vendorName: 'AWS', name: 'AWSManagedRulesAmazonIpReputationList' } },
                    visibilityConfig: visible('demo-reputation')
                },
                ...(signupDomain ? [{
                    name: 'signup-rate-per-address',
                    priority: 2,
                    action: { block: {} },
                    statement: {
                        rateBasedStatement: {
                            limit: SIGNUP_RATE_PER_IP,
                            aggregateKeyType: 'IP',
                            scopeDownStatement: {
                                byteMatchStatement: {
                                    fieldToMatch: { singleHeader: { Name: 'host' } },
                                    positionalConstraint: 'EXACTLY',
                                    searchString: signupDomain,
                                    textTransformations: [{ priority: 0, type: 'LOWERCASE' }]
                                }
                            }
                        }
                    },
                    visibilityConfig: visible('signup-rate')
                }] : [])
            ]
        });

        const origin = new HttpOrigin(props.originDomain, {
            protocolPolicy: cloudfront.OriginProtocolPolicy.HTTPS_ONLY,
            customHeaders: { 'X-Origin-Verify': this.parameter('OriginSecret', props.originSecretParameter, props.parameterRegion) }
        });
        const functionAssociations: cloudfront.FunctionAssociation[] | undefined = signupDomain ? [{
            function: new cloudfront.Function(this, 'Site', {
                code: cloudfront.FunctionCode.fromInline(siteFunctionCode(signupDomain)),
                runtime: cloudfront.FunctionRuntime.JS_2_0
            }),
            eventType: cloudfront.FunctionEventType.VIEWER_REQUEST
        }] : undefined;
        // Files named by their content; everything else goes to the server.
        const assets: cloudfront.BehaviorOptions = {
            origin,
            functionAssociations,
            viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
            cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED
        };
        const distribution = new cloudfront.Distribution(this, 'Distribution', {
            comment: `NalamDesk public demo (${props.stage})`,
            domainNames: signupDomain ? [props.domainName, signupDomain] : [props.domainName],
            certificate,
            webAclId: webAcl.attrArn,
            minimumProtocolVersion: cloudfront.SecurityPolicyProtocol.TLS_V1_2_2021,
            httpVersion: cloudfront.HttpVersion.HTTP2_AND_3,
            // Flat-rate plans serve from every edge and accept no price class.
            priceClass: cloudfront.PriceClass.PRICE_CLASS_ALL,
            enableLogging: false,
            defaultBehavior: {
                origin,
                functionAssociations,
                allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
                viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
                cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
                // Caddy picks the clinic by Host, so it must see the origin's name.
                originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER
            },
            additionalBehaviors: { '*.js': assets, '*.css': assets }
        });

        const plan = new CfnResource(this, 'FreePlan', {
            type: 'AWS::PricingPlanManager::Subscription',
            properties: {
                PlanFamily: 'CloudFront',
                PlanTier: 'FREE',
                ResourceArns: [distribution.distributionArn, webAcl.attrArn]
            }
        });

        const target = RecordTarget.fromAlias(new CloudFrontTarget(distribution));
        new ARecord(this, 'A', { zone, recordName: props.domainName, target });
        new AaaaRecord(this, 'Aaaa', { zone, recordName: props.domainName, target });
        if (signupDomain) {
            // Its own records win over the clinics' wildcard, which points at the host.
            new ARecord(this, 'SignupA', { zone, recordName: signupDomain, target });
            new AaaaRecord(this, 'SignupAaaa', { zone, recordName: signupDomain, target });
            new CfnOutput(this, 'SignupUrl', { value: `https://${signupDomain}` });
        }

        new CfnOutput(this, 'DemoUrl', { value: `https://${props.domainName}` });
        new CfnOutput(this, 'PlanStatus', { value: plan.getAtt('Status').toString() });
        new CfnOutput(this, 'PlanTier', { value: plan.getAtt('CurrentPlanTier').toString() });
    }

    /** A parameter from the clinics' region, read at deploy time. */
    private parameter(id: string, name: string, region: string): string {
        const read = {
            service: 'SSM',
            action: 'getParameter',
            parameters: { Name: name },
            region,
            physicalResourceId: PhysicalResourceId.of(name)
        };
        return new AwsCustomResource(this, id, {
            onCreate: read,
            onUpdate: read,
            installLatestAwsSdk: false,
            policy: AwsCustomResourcePolicy.fromSdkCalls({
                resources: [`arn:${this.partition}:ssm:${region}:${this.account}:parameter${name}`]
            })
        }).getResponseField('Parameter.Value');
    }
}
