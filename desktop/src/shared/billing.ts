// What the Plan screen is told (#404): BillingService makes it, from cloud/billing's answer.

export type PaidPlan = 'starter' | 'pro';
export type BillingPeriod = 'month' | 'year';

export interface PlanQuotas {
    abdmCallsPerDay: number;
    backupStoredBytes: number;
    backupUploadsPerDay: number;
}

export interface PlanOffer {
    plan: PaidPlan;
    period: BillingPeriod;
    /** Paise for one month or year. */
    price: number;
    quotas: PlanQuotas;
    /** What buying it now is and costs, with any credit; absent when it cannot be bought. */
    kind?: 'new' | 'renewal' | 'upgrade' | 'downgrade';
    amount?: number;
    unavailable?: 'too_early' | 'already_covered' | 'change_scheduled' | 'credit_exceeds';
}

export interface BillingDetails {
    configured: boolean;
    testMode: boolean;
    /** Whether the cloud limits a clinic by its plan yet. */
    enforced: boolean;
    plan: 'free' | 'starter' | 'pro' | 'legacy' | null;
    paidUntil: number | null;
    /** How the plan in force was bought, when it was bought. */
    period: BillingPeriod | null;
    next: { plan: string; at: number } | null;
    quotas: PlanQuotas;
    offers: PlanOffer[];
    /** `failed`: the latest try to pay this link did not go through. */
    pending: { url: string; plan: PaidPlan; period: BillingPeriod; amount: number; failed?: { at: number; reason: string } } | null;
    payments: { at: number; plan: PaidPlan; period: BillingPeriod; amount: number; paymentId: string; needsReview: boolean }[];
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
