import { inForce, PLAN_PRICES, type PaidPlanId, type PlanId, type Subscription } from '@nalamdesk/cloud-shared';

// What a yearly payment costs and what it buys (#404). One payment, not an
// autopay: the plan ends by itself, after a few days' grace, unless renewed.

const DAY_MS = 24 * 3_600_000;
export const YEAR_MS = 365 * DAY_MS;
export const GRACE_MS = 15 * DAY_MS;
/** How long before the end a clinic can pay for the next year. */
export const RENEW_WINDOW_MS = 60 * DAY_MS;
/** Razorpay's smallest charge, in paise. */
const MIN_PAISE = 100;

const RANK: Record<PlanId, number> = { free: 0, legacy: 0, starter: 1, pro: 2 };

export type PurchaseKind = 'new' | 'renewal' | 'upgrade' | 'downgrade';

export type Quote =
    | { ok: true; kind: PurchaseKind; amount: number; subscription: Subscription }
    | { ok: false; code: 'too_early' | 'already_covered' };

const prepaid = (plan: PlanId, periodEnd: number, next?: Subscription['next']): Subscription =>
    ({ plan, status: 'active', source: 'prepaid', periodEnd, graceUntil: periodEnd + GRACE_MS, ...(next ? { next } : {}) });

const isPaid = (plan: PlanId): plan is PaidPlanId => plan === 'starter' || plan === 'pro';

/** What paying for `plan` now costs, and the subscription it leaves. */
export function quote(current: Subscription | null, plan: PaidPlanId, nowMs: number): Quote {
    const full = PLAN_PRICES[plan];
    const has = current ? inForce(current, nowMs) : null;
    if (!current || !has || RANK[has] === 0) return { ok: true, kind: 'new', amount: full, subscription: prepaid(plan, nowMs + YEAR_MS) };

    const end = current.periodEnd;
    // Given by staff with no end: nothing to add unless it is a bigger plan.
    if (end === undefined && RANK[has] >= RANK[plan]) return { ok: false, code: 'already_covered' };

    if (RANK[plan] > RANK[has]) {
        // The unused part of a year already paid for comes off the price.
        const credit = current.source === 'prepaid' && isPaid(has) && end !== undefined
            ? Math.floor(PLAN_PRICES[has] * Math.max(0, end - nowMs) / YEAR_MS)
            : 0;
        return { ok: true, kind: 'upgrade', amount: Math.max(MIN_PAISE, full - credit), subscription: prepaid(plan, nowMs + YEAR_MS) };
    }

    if (end! - nowMs > RENEW_WINDOW_MS) return { ok: false, code: 'too_early' };
    const until = end! + YEAR_MS;
    // The same plan again, from where the last year stops.
    if (plan === has) return { ok: true, kind: 'renewal', amount: full, subscription: prepaid(plan, until) };
    // A smaller plan waits for the year already paid for to end.
    const subscription = end! > nowMs ? prepaid(has, until, { plan, at: end! }) : prepaid(plan, until);
    return { ok: true, kind: 'downgrade', amount: full, subscription };
}

/**
 * The subscription after a payment of `amount` for `plan` has arrived, or null
 * when a person has to look: the money does not fit what the plan is now.
 */
export function settle(current: Subscription | null, plan: PaidPlanId, amount: number, paidAt: number): Subscription | null {
    const now = quote(current, plan, paidAt);
    // Credit shrinks as days pass, so a link paid a day later is a little short.
    if (now.ok) return amount >= now.amount - PLAN_PRICES[plan] / 100 ? now.subscription : null;
    // Paid twice for the next year: each full price buys one.
    if (now.code !== 'too_early' || !current?.periodEnd || amount < PLAN_PRICES[plan]) return null;
    const waiting = current.next && paidAt < current.next.at ? current.next : undefined;
    if (plan !== (waiting?.plan ?? inForce(current, paidAt))) return null;
    return prepaid(waiting ? current.plan : plan, current.periodEnd + YEAR_MS, waiting);
}
