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
    starter: { abdmCallsPerDay: 0, backupStoredBytes: 10 * GiB, backupUploadsPerDay: 2, smsPerMonth: 100, emailPerMonth: 500 },
    pro: { abdmCallsPerDay: 0, backupStoredBytes: 40 * GiB, backupUploadsPerDay: 6, smsPerMonth: 500, emailPerMonth: 2000 },
    /** What every clinic had before plans. Staff can also grant it. */
    legacy: { abdmCallsPerDay: 2000, backupStoredBytes: 40 * GiB, backupUploadsPerDay: 6, smsPerMonth: 0, emailPerMonth: 0 }
} satisfies Record<string, Quotas>;

/** Sold on their own, beside a plan or without one. The ABDM relay is one. */
export const ADDONS = {
    abdm: { ...NONE, abdmCallsPerDay: 2000 }
} satisfies Record<string, Quotas>;

export type PlanId = keyof typeof PLANS;
export type AddonId = keyof typeof ADDONS;

export const isPlanId = (value: unknown): value is PlanId => typeof value === 'string' && Object.hasOwn(PLANS, value);
export const isAddonId = (value: unknown): value is AddonId => typeof value === 'string' && Object.hasOwn(ADDONS, value);

export type AccountStatus = 'active' | 'trialing' | 'past_due' | 'cancelled';

export interface Subscription {
    plan: PlanId;
    addons: AddonId[];
    status: AccountStatus;
    /** `manual`: set by staff. `payment`: kept up to date by the payment provider (#404). */
    source: 'manual' | 'payment';
    /** Epoch ms. When a cancelled, trial or manual subscription ends. */
    periodEnd?: number;
    /** Epoch ms. A failed payment keeps the plan until then. */
    graceUntil?: number;
    /** A change waiting for the period to end, such as a downgrade. */
    next?: { plan: PlanId; addons: AddonId[]; at: number };
}

/** Epoch ms at which the subscription runs out on its own; Infinity if it does not. */
export function endsAt({ status, source, periodEnd, graceUntil }: Subscription): number {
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
export function inForce(subscription: Subscription, nowMs: number): { plan: PlanId; addons: AddonId[] } | null {
    const next = changed(subscription, nowMs);
    if (next) return { plan: next.plan, addons: next.addons };
    return nowMs >= endsAt(subscription) ? null : { plan: subscription.plan, addons: subscription.addons };
}

/**
 * The quotas for a subscription. `floor` is what a clinic gets without paying:
 * `legacy` until plans are enforced, then `free`. No subscription ever gives
 * less than the floor, and each quota is the best of the floor, the plan and
 * the add-ons.
 */
export function quotasFor(subscription: Subscription | null, floor: PlanId, nowMs: number): Quotas {
    const bought = subscription ? inForce(subscription, nowMs) : null;
    const grants: Quotas[] = [PLANS[floor], ...(bought ? [PLANS[bought.plan], ...bought.addons.map((addon) => ADDONS[addon])] : [])];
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
