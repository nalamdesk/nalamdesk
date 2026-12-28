// The one name this app reads from cloud/core's Parameter Store contract
// (cloud/core/lib/contract.ts). Keep it in step.
export type Stage = 'sandbox' | 'production';

export const coreParam = (stage: Stage, name: 'hosted-zone-id' | 'mailbox-bucket-name') => `/nalamdesk/${stage}/core/${name}`;

export function parseStage(value: unknown): Stage {
    if (value === undefined || value === 'sandbox') return 'sandbox';
    if (value === 'production') return 'production';
    throw new Error(`Unknown stage "${String(value)}"; use sandbox or production.`);
}

/** clinics.<zone> in production, clinics-sandbox.<zone> otherwise; a clinic is <id>.<this>. */
export function clinicDomain(stage: Stage, zoneName: string): string {
    return stage === 'production' ? `clinics.${zoneName}` : `clinics-${stage}.${zoneName}`;
}

/** Where a clinic's vault key and one-time sign-in details live. */
export const clinicParameters = (stage: Stage) => `/nalamdesk/${stage}/clinics`;

/** Kept when a host is deleted. */
export const backupsStackName = (stage: Stage, host = 'a') => (host === 'a' ? `NalamdeskClinicBackups-${stage}` : `NalamdeskClinicBackups-${stage}-${host}`);

/** The offered releases, deployed apart from the host. */
export const releasesStackName = (stage: Stage, host = 'a') => (host === 'a' ? `NalamdeskClinicReleases-${stage}` : `NalamdeskClinicReleases-${stage}-${host}`);

/** The public demo's CloudFront distribution, in us-east-1. */
export const demoEdgeStackName = (stage: Stage) => `NalamdeskClinicsDemo-${stage}`;

/** The first host keeps the plain name. */
export const stackName = (stage: Stage, host = 'a') => (host === 'a' ? `NalamdeskClinics-${stage}` : `NalamdeskClinics-${stage}-${host}`);
