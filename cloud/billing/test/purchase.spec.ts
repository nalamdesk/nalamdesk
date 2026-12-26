import { inForce, PLAN_PRICES, type Subscription } from '@nalamdesk/cloud-shared';
import { describe, expect, it } from 'vitest';
import { after, quote as quoteFor, settle as settleFor, TERMS, YEAR_MS } from '../src/purchase.js';

const NOW = Date.UTC(2026, 11, 25);
const DAY = 24 * 3_600_000;
const GRACE_MS = TERMS.year.graceMs;
const prepaid = (plan: 'starter' | 'pro', end: number, extra: Partial<Subscription> = {}): Subscription =>
    ({ plan, status: 'active', source: 'prepaid', periodEnd: end, graceUntil: end + GRACE_MS, period: 'year', ...extra });
const monthly = (plan: 'starter' | 'pro', end: number, extra: Partial<Subscription> = {}): Subscription =>
    ({ plan, status: 'active', source: 'prepaid', periodEnd: end, graceUntil: end + TERMS.month.graceMs, period: 'month', ...extra });
const quote = (current: Subscription | null, plan: 'starter' | 'pro', now: number) => quoteFor(current, plan, 'year', now);
const settle = (current: Subscription | null, plan: 'starter' | 'pro', amount: number, now: number) =>
    settleFor(current, plan, 'year', amount, now, now);
const bought = (q: ReturnType<typeof quote>) => (q.ok ? q : undefined)!;

describe('what a payment costs and buys', () => {
    it('gives a clinic without a plan a year at the full price', () => {
        const q = bought(quote(null, 'starter', NOW));
        expect(q).toMatchObject({ kind: 'new', amount: PLAN_PRICES.starter.year });
        expect(q.subscription).toEqual(prepaid('starter', NOW + YEAR_MS));
    });

    it('ends the plan by itself, after the grace days', () => {
        const sub = prepaid('starter', NOW + YEAR_MS);
        expect(inForce(sub, NOW + YEAR_MS + GRACE_MS - 1)).toBe('starter');
        expect(inForce(sub, NOW + YEAR_MS + GRACE_MS)).toBeNull();
    });

    it('takes the unused part of the year off an upgrade', () => {
        const q = bought(quote(prepaid('starter', NOW + YEAR_MS / 2), 'pro', NOW));
        expect(q).toMatchObject({ kind: 'upgrade', amount: 649_900 });
        expect(q.subscription).toEqual(prepaid('pro', NOW + YEAR_MS));
    });

    it('asks for an upgrade in whole rupees, rounded down', () => {
        const q = bought(quote(prepaid('starter', NOW + YEAR_MS / 3), 'pro', NOW));
        // 7,999 less a third of 2,999 is 6,999.34.
        expect(q.amount).toBe(699_900);
    });

    it('gives no credit for a plan staff gave, or for one in its grace days', () => {
        const given: Subscription = { plan: 'starter', status: 'active', source: 'manual', periodEnd: NOW + YEAR_MS };
        expect(bought(quote(given, 'pro', NOW)).amount).toBe(PLAN_PRICES.pro.year);
        expect(bought(quote(prepaid('starter', NOW - DAY), 'pro', NOW)).amount).toBe(PLAN_PRICES.pro.year);
    });

    it('renews from where the last year stops, in the last 60 days or the grace days', () => {
        for (const end of [NOW + 30 * DAY, NOW - 5 * DAY]) {
            const q = bought(quote(prepaid('starter', end), 'starter', NOW));
            expect(q.kind).toBe('renewal');
            expect(q.subscription).toEqual(prepaid('starter', end + YEAR_MS));
        }
        expect(quote(prepaid('starter', NOW + 90 * DAY), 'starter', NOW)).toEqual({ ok: false, code: 'too_early' });
    });

    it('starts afresh once the grace days are over', () => {
        expect(bought(quote(prepaid('pro', NOW - 30 * DAY), 'starter', NOW))).toMatchObject({ kind: 'new', amount: PLAN_PRICES.starter.year });
    });

    it('lets a smaller plan wait for the paid year to end, then end itself', () => {
        const end = NOW + 10 * DAY;
        const q = bought(quote(prepaid('pro', end), 'starter', NOW));
        expect(q.kind).toBe('downgrade');
        expect(q.subscription.next).toEqual({ plan: 'starter', at: end, period: 'year' });
        expect(inForce(q.subscription, end - 1)).toBe('pro');
        expect(inForce(q.subscription, end)).toBe('starter');
        expect(inForce(q.subscription, end + YEAR_MS + GRACE_MS)).toBeNull();
    });

    it('sells nothing smaller than a plan staff gave for good', () => {
        const forever: Subscription = { plan: 'pro', status: 'active', source: 'manual' };
        expect(quote(forever, 'starter', NOW)).toEqual({ ok: false, code: 'already_covered' });
        expect(quote(forever, 'pro', NOW)).toEqual({ ok: false, code: 'already_covered' });
        expect(settle(forever, 'starter', PLAN_PRICES.starter.year, NOW)).toBeNull();
    });
});

describe('settling a payment', () => {
    it('accepts a link paid a day after it was priced, but not for less', () => {
        for (const current of [prepaid('starter', NOW + YEAR_MS / 2), monthly('starter', NOW + 20 * DAY)]) {
            const period = current.period!;
            const priced = bought(quoteFor(current, 'pro', period, NOW)).amount;
            expect(settleFor(current, 'pro', period, priced, NOW, NOW + DAY)).toMatchObject({ plan: 'pro' });
            expect(settleFor(current, 'pro', period, priced - 100, NOW, NOW + DAY)).toBeNull();
        }
    });

    it('adds a year when next year is paid for twice', () => {
        const once = prepaid('starter', NOW + YEAR_MS + 30 * DAY);
        expect(settle(once, 'starter', PLAN_PRICES.starter.year, NOW)).toEqual(prepaid('starter', once.periodEnd! + YEAR_MS));
        const waiting = prepaid('pro', NOW + 10 * DAY + YEAR_MS, { next: { plan: 'starter', at: NOW + 10 * DAY, period: 'year' } });
        expect(settle(waiting, 'starter', PLAN_PRICES.starter.year, NOW)).toEqual({ ...waiting, periodEnd: waiting.periodEnd! + YEAR_MS,
            graceUntil: waiting.periodEnd! + YEAR_MS + GRACE_MS });
    });

    it('leaves a short second payment to a person', () => {
        expect(settle(prepaid('pro', NOW + YEAR_MS), 'pro', 100_000, NOW)).toBeNull();
    });
});

describe('monthly plans', () => {
    it('costs the monthly price and ends a month on, after a week of grace', () => {
        const q = bought(quoteFor(null, 'starter', 'month', NOW));
        expect(q).toMatchObject({ kind: 'new', amount: 29_900 });
        expect(q.subscription).toEqual(monthly('starter', Date.UTC(2027, 0, 25)));
        expect(inForce(q.subscription, Date.UTC(2027, 0, 25) + 7 * DAY)).toBeNull();
    });

    it('keeps the same day of the month, or the month\'s last one', () => {
        expect(after(Date.UTC(2027, 0, 31), 'month')).toBe(Date.UTC(2027, 1, 28));
        expect(after(Date.UTC(2027, 11, 15), 'month')).toBe(Date.UTC(2028, 0, 15));
    });

    it('can be paid for the next month in the last seven days', () => {
        const end = NOW + 6 * DAY;
        expect(bought(quoteFor(monthly('pro', end), 'pro', 'month', NOW)).subscription).toEqual(monthly('pro', after(end, 'month')));
        expect(quoteFor(monthly('pro', NOW + 8 * DAY), 'pro', 'month', NOW)).toEqual({ ok: false, code: 'too_early' });
    });

    it('can move to yearly at any time, keeping the days already paid', () => {
        const end = NOW + 25 * DAY;
        const q = bought(quoteFor(monthly('starter', end), 'starter', 'year', NOW));
        expect(q).toMatchObject({ kind: 'renewal', amount: 299_900 });
        expect(q.subscription).toEqual(prepaid('starter', end + YEAR_MS));
    });

    it('does not move a year to months before the last seven days', () => {
        expect(quoteFor(prepaid('starter', NOW + 30 * DAY), 'starter', 'month', NOW)).toEqual({ ok: false, code: 'too_early' });
    });

    it('credits an unused month at what a month costs, and no more than was paid', () => {
        expect(bought(quoteFor(monthly('starter', NOW + 31 * DAY), 'pro', 'month', NOW)).amount).toBe(79_900 - 29_900);
        expect(quoteFor(prepaid('starter', NOW + YEAR_MS), 'pro', 'month', NOW)).toEqual({ ok: false, code: 'credit_exceeds' });
    });

    it('adds only more of the scheduled plan while a change is waiting', () => {
        const end = NOW + 5 * DAY;
        const down = bought(quoteFor(monthly('pro', end), 'starter', 'month', NOW)).subscription;
        expect(down).toMatchObject({ plan: 'pro', next: { plan: 'starter', at: end, period: 'month' } });
        expect(quoteFor(down, 'pro', 'year', NOW)).toEqual({ ok: false, code: 'change_scheduled' });
        const more = bought(quoteFor(down, 'starter', 'year', NOW)).subscription;
        expect(more).toMatchObject({ plan: 'pro', next: { plan: 'starter', at: end, period: 'year' }, periodEnd: down.periodEnd! + YEAR_MS });
    });
});
