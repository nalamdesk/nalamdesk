// The Core names this stack reads (cloud/core/lib/contract.ts) and the ones it
// publishes for scripts/clinics.ts.
export type Stage = 'sandbox' | 'production';

export const coreParam = (stage: Stage, name: 'code-bucket-name' | 'hosted-zone-id' | 'accounts-table-name') => `/nalamdesk/${stage}/core/${name}`;
export const backupParam = (stage: Stage, name: 'table-name' | 'bucket-name' | 'url') => `/nalamdesk/${stage}/backup/${name}`;

export function parseStage(value: unknown): Stage {
    if (value === undefined || value === 'sandbox') return 'sandbox';
    if (value === 'production') return 'production';
    throw new Error(`Unknown stage "${String(value)}"; use sandbox or production.`);
}

/** backup.<zone> in production, backup-sandbox.<zone> otherwise. */
export const backupDomain = (stage: Stage, zoneName: string) => (stage === 'production' ? `backup.${zoneName}` : `backup-${stage}.${zoneName}`);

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
