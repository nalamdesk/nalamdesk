// NalamDesk Cloud plans (#403): the one place their quotas are written down.
// The relay, private backup and the staff script all read them from here.
//
// The desktop app and self-hosted servers need no plan: quotas only bound
// what NalamDesk's own cloud does for a clinic. Numbers are not final until
// prices are (#404).

const GiB = 1024 * 1024 * 1024;

export interface Quotas {
    /** ABDM calls per day (IST) through the relay. */
    abdmCallsPerDay: number;
    /** Every stored backup copy of the account together. */
    backupStoredBytes: number;
    backupUploadsPerDay: number;
    smsPerMonth: number;
    emailPerMonth: number;
}

const NONE: Quotas = { abdmCallsPerDay: 0, backupStoredBytes: 0, backupUploadsPerDay: 0, smsPerMonth: 0, emailPerMonth: 0 };

export const PLANS = {
    free: NONE,
    starter: { abdmCallsPerDay: 2000, backupStoredBytes: 10 * GiB, backupUploadsPerDay: 2, smsPerMonth: 100, emailPerMonth: 500 },
    pro: { abdmCallsPerDay: 10_000, backupStoredBytes: 40 * GiB, backupUploadsPerDay: 6, smsPerMonth: 500, emailPerMonth: 2000 },
    /** What every clinic had before plans. Staff can also grant it. */
    legacy: { abdmCallsPerDay: 2000, backupStoredBytes: 40 * GiB, backupUploadsPerDay: 6, smsPerMonth: 0, emailPerMonth: 0 }
} satisfies Record<string, Quotas>;

export type PlanId = keyof typeof PLANS;

/**
 * The plans a clinic can buy, with their price in paise for a month and for a
 * year (#404). A year costs about ten months.
 */
export const PLAN_PRICES = {
    starter: { month: 29_900, year: 299_900 },
    pro: { month: 79_900, year: 799_900 }
} as const;
export type BillingPeriod = 'month' | 'year';
export const isBillingPeriod = (value: unknown): value is BillingPeriod => value === 'month' || value === 'year';
export type PaidPlanId = keyof typeof PLAN_PRICES;
export const isPaidPlanId = (value: unknown): value is PaidPlanId => typeof value === 'string' && Object.hasOwn(PLAN_PRICES, value);

export const isPlanId = (value: unknown): value is PlanId => typeof value === 'string' && Object.hasOwn(PLANS, value);

export type AccountStatus = 'active' | 'trialing' | 'past_due' | 'cancelled';

export interface Subscription {
    plan: PlanId;
    status: AccountStatus;
    /**
     * `manual`: set by staff. `payment`: kept up to date by the payment
     * provider. `prepaid`: paid once for a fixed time (#404).
     */
    source: 'manual' | 'payment' | 'prepaid';
    /** Epoch ms. When a cancelled, trial or manual subscription ends. */
    periodEnd?: number;
    /** Epoch ms. A failed payment, or a prepaid plan that ran out, keeps the plan until then. */
    graceUntil?: number;
    /** How long a prepaid plan was bought for; a year when absent. */
    period?: BillingPeriod;
    /** A change waiting for the period to end, such as a downgrade. */
    next?: { plan: PlanId; at: number; period?: BillingPeriod };
}

/** Epoch ms at which the subscription runs out on its own; Infinity if it does not. */
export function endsAt({ status, source, periodEnd, graceUntil }: Subscription): number {
    // Nothing renews a prepaid plan by itself, so the clock ends it.
    if (source === 'prepaid') return graceUntil ?? periodEnd ?? 0;
    if (status === 'cancelled') return periodEnd ?? 0;
    if (status === 'past_due') return graceUntil ?? periodEnd ?? 0;
    // A paid plan is not dropped by the clock: a late webhook must not cut a clinic off (#404).
    return status === 'trialing' || source === 'manual' ? periodEnd ?? Infinity : Infinity;
}

/** The scheduled change, once it has taken over. A subscription that was cancelled, unpaid or already over never gets one. */
export function changed(subscription: Subscription, nowMs: number): Subscription['next'] {
    const { next, status } = subscription;
    if (!next || status === 'cancelled' || status === 'past_due') return undefined;
    return nowMs >= next.at && endsAt(subscription) >= next.at ? next : undefined;
}

/** What the subscription buys right now, or null once it has run out. */
export function inForce(subscription: Subscription, nowMs: number): PlanId | null {
    const next = changed(subscription, nowMs);
    // A prepaid plan still ends when the time paid for is up, changed or not.
    if (next) return subscription.source === 'prepaid' && nowMs >= endsAt(subscription) ? null : next.plan;
    return nowMs >= endsAt(subscription) ? null : subscription.plan;
}

/**
 * The quotas for a subscription. `floor` is what a clinic gets without paying:
 * `legacy` until plans are enforced, then `free`. No subscription ever gives
 * less than the floor: each quota is the better of the floor and the plan.
 */
export function quotasFor(subscription: Subscription | null, floor: PlanId, nowMs: number): Quotas {
    const bought = subscription ? inForce(subscription, nowMs) : null;
    const grants: Quotas[] = [PLANS[floor], ...(bought ? [PLANS[bought]] : [])];
    const best = (key: keyof Quotas) => Math.max(...grants.map((grant) => grant[key]));
    return {
        abdmCallsPerDay: best('abdmCallsPerDay'),
        backupStoredBytes: best('backupStoredBytes'),
        backupUploadsPerDay: best('backupUploadsPerDay'),
        smsPerMonth: best('smsPerMonth'),
        emailPerMonth: best('emailPerMonth')
    };
}

/** The stage's floor, from PLAN_DEFAULT. Anything but `free` leaves enforcement off. */
export const planFloor = (value: string | undefined): PlanId => (value === 'free' ? 'free' : 'legacy');
