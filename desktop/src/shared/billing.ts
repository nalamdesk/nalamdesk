// What the Plan screen is told (#404): BillingService makes it, from cloud/billing's answer.

export type PaidPlan = 'starter' | 'pro';

export interface PlanQuotas {
    abdmCallsPerDay: number;
    backupStoredBytes: number;
    backupUploadsPerDay: number;
}

export interface PlanOffer {
    plan: PaidPlan;
    /** Paise a year. */
    price: number;
    quotas: PlanQuotas;
    /** What buying it now is and costs, with any credit; absent when it cannot be bought. */
    kind?: 'new' | 'renewal' | 'upgrade' | 'downgrade';
    amount?: number;
    unavailable?: 'too_early' | 'already_covered';
}

export interface BillingDetails {
    configured: boolean;
    testMode: boolean;
    /** Whether the cloud limits a clinic by its plan yet. */
    enforced: boolean;
    plan: 'free' | 'starter' | 'pro' | 'legacy' | null;
    paidUntil: number | null;
    next: { plan: string; at: number } | null;
    quotas: PlanQuotas;
    offers: PlanOffer[];
    pending: { url: string; plan: PaidPlan; amount: number } | null;
    payments: { at: number; plan: PaidPlan; amount: number; paymentId: string; needsReview: boolean }[];
}

export type BillingView =
    /** `available`: this build has a billing service. `linked`: the cloud knows this clinic. */
    | { available: false; linked: false }
    | { available: true; linked: false }
    | ({ available: true; linked: true } & BillingDetails);

export interface Checkout {
    url: string;
    amount: number;
    testMode: boolean;
}
