// The names this stack reads (cloud/core/lib/contract.ts and
// cloud/backup/infra/contract.ts) and the ones staff create by hand.
export type Stage = 'sandbox' | 'production';

export const coreParam = (stage: Stage, name: 'code-bucket-name' | 'hosted-zone-id' | 'accounts-table-name' | 'devices-table-name' | 'nonces-table-name') =>
    `/nalamdesk/${stage}/core/${name}`;
export const backupTableParam = (stage: Stage) => `/nalamdesk/${stage}/backup/table-name`;
export const billingParam = (stage: Stage, name: 'url' | 'razorpay-key-id' | 'razorpay-key-secret' | 'razorpay-webhook-secret') =>
    `/nalamdesk/${stage}/billing/${name}`;

export function parseStage(value: unknown): Stage {
    if (value === undefined || value === 'sandbox') return 'sandbox';
    if (value === 'production') return 'production';
    throw new Error(`Unknown stage "${String(value)}"; use sandbox or production.`);
}

/** billing.<zone> in production, billing-sandbox.<zone> otherwise. */
export const billingDomain = (stage: Stage, zoneName: string) => (stage === 'production' ? `billing.${zoneName}` : `billing-${stage}.${zoneName}`);
