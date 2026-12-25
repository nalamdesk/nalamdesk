import { inForce, PLAN_PRICES, type Subscription } from '@nalamdesk/cloud-shared';
import { describe, expect, it } from 'vitest';
import { GRACE_MS, quote, settle, YEAR_MS } from '../src/purchase.js';

const NOW = Date.UTC(2026, 11, 25);
const DAY = 24 * 3_600_000;
const prepaid = (plan: 'starter' | 'pro', end: number, extra: Partial<Subscription> = {}): Subscription =>
    ({ plan, status: 'active', source: 'prepaid', periodEnd: end, graceUntil: end + GRACE_MS, ...extra });
const bought = (q: ReturnType<typeof quote>) => (q.ok ? q : undefined)!;

describe('what a payment costs and buys', () => {
    it('gives a clinic without a plan a year at the full price', () => {
        const q = bought(quote(null, 'starter', NOW));
        expect(q).toMatchObject({ kind: 'new', amount: PLAN_PRICES.starter });
        expect(q.subscription).toEqual(prepaid('starter', NOW + YEAR_MS));
    });

    it('ends the plan by itself, after the grace days', () => {
        const sub = prepaid('starter', NOW + YEAR_MS);
        expect(inForce(sub, NOW + YEAR_MS + GRACE_MS - 1)).toBe('starter');
        expect(inForce(sub, NOW + YEAR_MS + GRACE_MS)).toBeNull();
    });

    it('takes the unused part of the year off an upgrade', () => {
        const q = bought(quote(prepaid('starter', NOW + YEAR_MS / 2), 'pro', NOW));
        expect(q).toMatchObject({ kind: 'upgrade', amount: PLAN_PRICES.pro - PLAN_PRICES.starter / 2 });
        expect(q.subscription).toEqual(prepaid('pro', NOW + YEAR_MS));
    });

    it('gives no credit for a plan staff gave, or for one in its grace days', () => {
        const given: Subscription = { plan: 'starter', status: 'active', source: 'manual', periodEnd: NOW + YEAR_MS };
        expect(bought(quote(given, 'pro', NOW)).amount).toBe(PLAN_PRICES.pro);
        expect(bought(quote(prepaid('starter', NOW - DAY), 'pro', NOW)).amount).toBe(PLAN_PRICES.pro);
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
        expect(bought(quote(prepaid('pro', NOW - 30 * DAY), 'starter', NOW))).toMatchObject({ kind: 'new', amount: PLAN_PRICES.starter });
    });

    it('lets a smaller plan wait for the paid year to end, then end itself', () => {
        const end = NOW + 10 * DAY;
        const q = bought(quote(prepaid('pro', end), 'starter', NOW));
        expect(q.kind).toBe('downgrade');
        expect(inForce(q.subscription, end - 1)).toBe('pro');
        expect(inForce(q.subscription, end)).toBe('starter');
        expect(inForce(q.subscription, end + YEAR_MS + GRACE_MS)).toBeNull();
    });

    it('sells nothing smaller than a plan staff gave for good', () => {
        const forever: Subscription = { plan: 'pro', status: 'active', source: 'manual' };
        expect(quote(forever, 'starter', NOW)).toEqual({ ok: false, code: 'already_covered' });
        expect(quote(forever, 'pro', NOW)).toEqual({ ok: false, code: 'already_covered' });
        expect(settle(forever, 'starter', PLAN_PRICES.starter, NOW)).toBeNull();
    });
});

describe('settling a payment', () => {
    it('accepts a link paid a day after it was priced', () => {
        const current = prepaid('starter', NOW + YEAR_MS / 2);
        const priced = bought(quote(current, 'pro', NOW)).amount;
        expect(settle(current, 'pro', priced, NOW + DAY)).toMatchObject({ plan: 'pro' });
        expect(settle(current, 'pro', priced - 50_000, NOW + DAY)).toBeNull();
    });

    it('adds a year when next year is paid for twice', () => {
        const once = prepaid('starter', NOW + YEAR_MS + 30 * DAY);
        expect(settle(once, 'starter', PLAN_PRICES.starter, NOW)).toEqual(prepaid('starter', once.periodEnd! + YEAR_MS));
        const waiting = prepaid('pro', NOW + 10 * DAY + YEAR_MS, { next: { plan: 'starter', at: NOW + 10 * DAY } });
        expect(settle(waiting, 'starter', PLAN_PRICES.starter, NOW)).toEqual({ ...waiting, periodEnd: waiting.periodEnd! + YEAR_MS,
            graceUntil: waiting.periodEnd! + YEAR_MS + GRACE_MS });
    });

    it('leaves a short second payment to a person', () => {
        expect(settle(prepaid('pro', NOW + YEAR_MS), 'pro', 100_000, NOW)).toBeNull();
    });
});
