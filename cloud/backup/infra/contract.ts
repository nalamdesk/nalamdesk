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
