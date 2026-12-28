// Copy of the names cloud/core publishes in Parameter Store
// (cloud/core/lib/contract.ts). Keep the two in step.
export type Stage = 'sandbox' | 'production';

export type CoreParamName =
    | 'devices-table-name'
    | 'nonces-table-name'
    | 'pairing-table-name'
    | 'clinic-ids-table-name'
    | 'accounts-table-name'
    | 'ops-user-pool-id'
    | 'ops-client-id'
    | 'ops-auth-domain'
    | 'code-bucket-name'
    | 'hosted-zone-id'
    | 'bridge-certificate-arn'
    | 'mailbox-table-name'
    | 'mailbox-bucket-name'
    | 'iot-data-endpoint'
    | 'iot-policy-name'
    | 'doorbell-topic-prefix';

export const coreParam = (stage: Stage, name: CoreParamName) => `/nalamdesk/${stage}/core/${name}`;

/**
 * Vendor credentials and the pairing-code pepper, created out of band
 * (CloudFormation cannot create a SecureString). `wake-key` the relay makes
 * itself, the first time a phone asks to be woken.
 */
export const relayParam = (stage: Stage, name: 'abdm-client-id' | 'abdm-client-secret' | 'pairing-pepper' | 'web-acl-arn' | 'wake-key') => `/nalamdesk/${stage}/relay/${name}`;

export function parseStage(value: unknown): Stage {
    if (value === undefined || value === 'sandbox') return 'sandbox';
    if (value === 'production') return 'production';
    throw new Error(`Unknown stage "${String(value)}"; use sandbox or production.`);
}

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
