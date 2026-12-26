import { inForce, PLAN_PRICES, type BillingPeriod, type PaidPlanId, type PlanId, type Subscription } from '@nalamdesk/cloud-shared';

// What a payment costs and what it buys (#404). One payment for a month or a
// year, not an autopay: the plan ends by itself, after a few days' grace,
// unless paid again.

const DAY_MS = 24 * 3_600_000;
export const YEAR_MS = 365 * DAY_MS;

export const TERMS = {
    /** `graceMs` is kept after the end; `renewMs` before it, the next one can be paid. */
    month: { graceMs: 7 * DAY_MS, renewMs: 7 * DAY_MS },
    year: { graceMs: 15 * DAY_MS, renewMs: 60 * DAY_MS }
} as const;

/** What a paid price covered, for credit: the longest month, so credit never exceeds what was paid. */
const LENGTH_MS = { month: 31 * DAY_MS, year: YEAR_MS } as const;

/** Razorpay's smallest charge, in paise. */
const MIN_PAISE = 100;

const RANK: Record<PlanId, number> = { free: 0, legacy: 0, starter: 1, pro: 2 };

export type PurchaseKind = 'new' | 'renewal' | 'upgrade' | 'downgrade';

export type Refusal = 'too_early' | 'already_covered' | 'change_scheduled' | 'credit_exceeds';

export type Quote =
    | { ok: true; kind: PurchaseKind; amount: number; subscription: Subscription }
    | { ok: false; code: Refusal };

/** A year on, or the same day next month (the month's last day where it has none). */
export function after(from: number, period: BillingPeriod): number {
    if (period === 'year') return from + YEAR_MS;
    const date = new Date(from);
    const day = date.getUTCDate();
    date.setUTCDate(1);
    date.setUTCMonth(date.getUTCMonth() + 1);
    const last = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
    date.setUTCDate(Math.min(day, last));
    return date.getTime();
}

function prepaid(plan: PlanId, periodEnd: number, period: BillingPeriod, next?: Subscription['next']): Subscription {
    // The grace is that of whatever was paid for last.
    const graceUntil = periodEnd + TERMS[next?.period ?? period].graceMs;
    return { plan, status: 'active', source: 'prepaid', periodEnd, graceUntil, period, ...(next ? { next } : {}) };
}

const isPaid = (plan: PlanId): plan is PaidPlanId => plan === 'starter' || plan === 'pro';

/** How the plan in force now was bought. */
export function periodNow(current: Subscription, nowMs: number): BillingPeriod {
    const { next, period } = current;
    return (next && nowMs >= next.at ? next.period : period) ?? 'year';
}

/** What is left of the money already paid, in paise. */
function unused(current: Subscription, has: PlanId, nowMs: number): number {
    if (current.source !== 'prepaid' || current.periodEnd === undefined || !isPaid(has)) return 0;
    const period = periodNow(current, nowMs);
    return Math.floor(PLAN_PRICES[has][period] * Math.max(0, current.periodEnd - nowMs) / LENGTH_MS[period]);
}

/** What paying for `plan` for a `period` costs now, and the subscription it leaves. */
export function quote(current: Subscription | null, plan: PaidPlanId, period: BillingPeriod, nowMs: number): Quote {
    const full = PLAN_PRICES[plan][period];
    const has = current ? inForce(current, nowMs) : null;
    if (!current || !has || RANK[has] === 0) {
        return { ok: true, kind: 'new', amount: full, subscription: prepaid(plan, after(nowMs, period), period) };
    }

    const end = current.periodEnd;
    // Given by staff with no end: nothing to add unless it is a bigger plan.
    if (end === undefined && RANK[has] >= RANK[plan]) return { ok: false, code: 'already_covered' };

    if (RANK[plan] > RANK[has]) {
        // The unused part of what was already paid for comes off the price, rounded down to whole rupees.
        const credit = unused(current, has, nowMs);
        if (credit >= full) return { ok: false, code: 'credit_exceeds' };
        return { ok: true, kind: 'upgrade', amount: Math.max(MIN_PAISE, Math.floor((full - credit) / 100) * 100), subscription: prepaid(plan, after(nowMs, period), period) };
    }

    const scheduled = current.next && nowMs < current.next.at ? current.next : undefined;
    const paidBy = periodNow(current, nowMs);
    // Moving from monthly to yearly on the same plan need not wait for the month to end.
    const longer = plan === has && !scheduled && paidBy === 'month' && period === 'year';
    if (!longer && end! - nowMs > TERMS[period].renewMs) return { ok: false, code: 'too_early' };

    if (scheduled) {
        // Only more of what comes next; anything else would lose time already paid for.
        if (plan !== scheduled.plan) return { ok: false, code: 'change_scheduled' };
        return { ok: true, kind: 'renewal', amount: full, subscription: prepaid(has, after(end!, period), paidBy, { ...scheduled, period }) };
    }
    const until = after(Math.max(end!, longer ? nowMs : end!), period);
    // The same plan again, from where the paid time stops.
    if (plan === has) return { ok: true, kind: 'renewal', amount: full, subscription: prepaid(plan, until, period) };
    // A smaller plan waits for the time already paid for to end.
    const subscription = end! > nowMs ? prepaid(has, until, paidBy, { plan, at: end!, period }) : prepaid(plan, until, period);
    return { ok: true, kind: 'downgrade', amount: full, subscription };
}

/**
 * The subscription after a payment of `amount`, for a link made at `quotedAt`,
 * has arrived; null when a person has to look, because the money does not fit
 * what the plan is now.
 */
export function settle(
    current: Subscription | null, plan: PaidPlanId, period: BillingPeriod, amount: number, quotedAt: number, paidAt: number
): Subscription | null {
    const now = quote(current, plan, period, paidAt);
    if (now.ok) {
        // Credit shrinks by the hour, so the link may ask a little less than today's price.
        const then = quote(current, plan, period, quotedAt);
        return amount >= Math.min(now.amount, then.ok ? then.amount : now.amount) ? now.subscription : null;
    }
    // Paid twice for the next one: each full price buys one.
    if (now.code !== 'too_early' || !current?.periodEnd || amount < PLAN_PRICES[plan][period]) return null;
    const waiting = current.next && paidAt < current.next.at ? current.next : undefined;
    if (plan !== (waiting?.plan ?? inForce(current, paidAt))) return null;
    const until = after(current.periodEnd, period);
    return waiting
        ? prepaid(current.plan, until, periodNow(current, paidAt), { ...waiting, period })
        : prepaid(plan, until, period);
}
