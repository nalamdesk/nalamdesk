// Copy of the names cloud/core publishes in Parameter Store
// (cloud/core/lib/contract.ts). Keep the two in step.
export type Stage = 'sandbox' | 'production';

export type CoreParamName =
    | 'devices-table-name'
    | 'nonces-table-name'
    | 'code-bucket-name'
    | 'hosted-zone-id'
    | 'booking-certificate-arn'
    | 'mailbox-table-name'
    | 'mailbox-bucket-name'
    | 'iot-data-endpoint'
    | 'doorbell-topic-prefix'
    | 'ops-user-pool-id'
    | 'ops-auth-domain'
    | 'review-client-id';

export const coreParam = (stage: Stage, name: CoreParamName) => `/nalamdesk/${stage}/core/${name}`;

/** Phone-limit HMAC key, a SecureString created by scripts/deploy.sh (CloudFormation cannot create one). */
export const phonePepperParam = (stage: Stage) => `/nalamdesk/${stage}/booking/phone-pepper`;

/** The deployment's own daily caps, created by hand so their values stay out of this repository. Optional. */
export const limitsParam = (stage: Stage) => `/nalamdesk/${stage}/booking/limits`;

/** The WhatsApp sending number and template, created by hand once the number is linked. Optional. */
export const whatsAppParam = (stage: Stage) => `/nalamdesk/${stage}/booking/whatsapp`;

/** `{"clientId": "..."}` of the site's Google OAuth client, which is public. Optional. */
export const googleParam = (stage: Stage) => `/nalamdesk/${stage}/booking/google`;

/**
 * ARN of the WAF web ACL that CloudFront's flat-rate (Free) plan attached to
 * the booking distribution, kept by hand since no CloudFormation resource owns it.
 */
export const webAclParam = (stage: Stage) => `/nalamdesk/${stage}/booking/web-acl-arn`;

export function parseStage(value: unknown): Stage {
    if (value === undefined || value === 'sandbox') return 'sandbox';
    if (value === 'production') return 'production';
    throw new Error(`Unknown stage "${String(value)}"; use sandbox or production.`);
}

/** book.<zone> in production, book-sandbox.<zone> otherwise. */
export function stageDomain(stage: Stage, label: string, zoneName: string): string {
    return stage === 'production' ? `${label}.${zoneName}` : `${label}-${stage}.${zoneName}`;
}

/**
 * Production names read nalamdesk-prod-<service>-<resource>. The sandbox keeps
 * the names it was built with (`sandbox`, or CloudFormation's own when there is
 * none): renaming a resource replaces it, and its data with it. Every cloud
 * package keeps a copy of this; keep them in step.
 */
export function physicalName(stage: Stage, name: string, sandbox: string): string;
export function physicalName(stage: Stage, name: string): string | undefined;
export function physicalName(stage: Stage, name: string, sandbox?: string): string | undefined {
    return stage === 'production' ? `nalamdesk-prod-${name}` : sandbox;
}

/** IAM compares tag keys without case, so each stage has one set of keys. */
export function stackTags(stage: Stage, service: string): Record<string, string> {
    return stage === 'production'
        ? { Project: 'nalamdesk', Environment: 'production', Service: service, ManagedBy: 'cdk' }
        : { project: 'nalamdesk', stage };
}
