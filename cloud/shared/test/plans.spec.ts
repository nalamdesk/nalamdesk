import { describe, expect, it } from 'vitest';
import { createEntitlements, PlanStore } from '../src/planStore.js';
import { planFloor, PLANS, quotasFor, type Subscription } from '../src/plans.js';
import * as plans from '../src/plans.js';
import { fakeAccountsTable } from '../src/memoryAccounts.js';

const NOW = Date.UTC(2026, 11, 24, 10, 0, 0);
const DAY = 86_400_000;
const paid = (extra: Partial<Subscription> = {}): Subscription => ({ plan: 'pro', addons: [], status: 'active', source: 'payment', ...extra });

describe('plan quotas', () => {
    it('gives nothing without a plan once enforced, and the old limits until then', () => {
        expect(quotasFor(null, 'free', NOW)).toEqual(PLANS.free);
        expect(quotasFor(null, 'legacy', NOW)).toEqual(PLANS.legacy);
        expect(planFloor('free')).toBe('free');
        expect(planFloor(undefined)).toBe('legacy');
        expect(planFloor('typo')).toBe('legacy');
    });

    it('never gives less than the floor: a smaller plan before enforcement changes nothing downwards', () => {
        const quotas = quotasFor(paid({ plan: 'starter' }), 'legacy', NOW);
        expect(quotas.backupStoredBytes).toBe(PLANS.legacy.backupStoredBytes);
        expect(quotas.abdmCallsPerDay).toBe(PLANS.legacy.abdmCallsPerDay);
        expect(quotas.smsPerMonth).toBe(PLANS.starter.smsPerMonth);
    });

    it('sells ABDM on its own, with or without a plan', () => {
        expect(quotasFor(paid(), 'free', NOW).abdmCallsPerDay).toBe(0);
        const only = quotasFor(paid({ plan: 'free', addons: ['abdm'] }), 'free', NOW);
        expect(only).toEqual({ ...PLANS.free, abdmCallsPerDay: 2000 });
    });

    it.each<[string, Subscription, boolean]>([
        ['a cancelled plan before its period ends', paid({ status: 'cancelled', periodEnd: NOW + DAY }), true],
        ['a cancelled plan after it', paid({ status: 'cancelled', periodEnd: NOW }), false],
        ['a failed payment in grace', paid({ status: 'past_due', periodEnd: NOW - DAY, graceUntil: NOW + DAY }), true],
        ['a failed payment after grace', paid({ status: 'past_due', periodEnd: NOW - 2 * DAY, graceUntil: NOW - DAY }), false],
        ['a paid plan whose renewal webhook is late', paid({ periodEnd: NOW - DAY }), true],
        ['a staff grant past its end date', paid({ source: 'manual', periodEnd: NOW - 1 }), false],
        ['a finished trial', paid({ status: 'trialing', periodEnd: NOW - 1 }), false]
    ])('%s', (_name, subscription, inForce) => {
        expect(quotasFor(subscription, 'free', NOW).smsPerMonth).toBe(inForce ? PLANS.pro.smsPerMonth : 0);
    });

    it('applies a downgrade when its date comes, not before', () => {
        const subscription = paid({ next: { plan: 'starter', addons: [], at: NOW + DAY } });
        expect(quotasFor(subscription, 'free', NOW).smsPerMonth).toBe(PLANS.pro.smsPerMonth);
        expect(quotasFor(subscription, 'free', NOW + DAY).smsPerMonth).toBe(PLANS.starter.smsPerMonth);
    });

    it.each<[string, Partial<Subscription>]>([
        ['cancelled', { status: 'cancelled', periodEnd: NOW }],
        ['unpaid past its grace', { status: 'past_due', graceUntil: NOW }],
        ['a trial that ended first', { status: 'trialing', periodEnd: NOW }],
        ['a staff grant that ended first', { source: 'manual', periodEnd: NOW }]
    ])('never brings back a subscription that is %s with a scheduled change', (_name, extra) => {
        const subscription = paid({ ...extra, next: { plan: 'starter', addons: ['abdm'], at: NOW + DAY } });
        expect(quotasFor(subscription, 'free', NOW + 2 * DAY)).toEqual(PLANS.free);
    });

    it('applies a change scheduled for the day the period ends', () => {
        const subscription = paid({ source: 'manual', periodEnd: NOW + DAY, next: { plan: 'starter', addons: [], at: NOW + DAY } });
        expect(quotasFor(subscription, 'free', NOW + 2 * DAY).smsPerMonth).toBe(PLANS.starter.smsPerMonth);
    });

    it('knows only its own plan names', () => {
        expect(plans.isPlanId('pro')).toBe(true);
        expect(plans.isPlanId('toString')).toBe(false);
        expect(plans.isAddonId('constructor')).toBe(false);
    });
});

describe('PlanStore', () => {
    const relay = { kind: 'relay' as const, id: 'cln_1' };
    const folder = { kind: 'backup' as const, id: 'b1' };

    it('makes an account on the first plan, and audits every change with who made it', async () => {
        const table = fakeAccountsTable();
        const store = new PlanStore('accounts', table.client, () => NOW);
        expect(await store.accountFor(relay)).toBeNull();
        const first = await store.setSubscription(relay, paid(), 'asha');
        const second = await store.setSubscription(relay, paid({ plan: 'starter', addons: ['abdm'], next: { plan: 'free', addons: [], at: NOW + DAY } }), 'ravi');
        expect(second.accountId).toBe(first.accountId);
        expect(await store.accountFor(relay)).toEqual(second);
        const audits = [...table.items.entries()].filter(([pk]) => pk.startsWith('audit#')).map(([, item]) => item);
        expect(audits.map((item) => item['actor']?.S)).toEqual(['asha', 'ravi']);
        expect(JSON.parse(audits[1]!['before']!.S!).plan).toBe('pro');
        expect(JSON.parse(audits[1]!['after']!.S!).plan).toBe('starter');
    });

    it('covers several members with one account, and never moves one that is taken', async () => {
        const table = fakeAccountsTable();
        const store = new PlanStore('accounts', table.client, () => NOW);
        const account = await store.setSubscription(relay, paid(), 'asha');
        await store.link(account.accountId, folder, 'asha');
        expect((await store.accountFor(folder))?.accountId).toBe(account.accountId);
        const other = await store.setSubscription({ kind: 'relay', id: 'cln_2' }, paid(), 'asha');
        await expect(store.link(other.accountId, folder, 'asha')).rejects.toThrow('already belongs');
        await expect(store.link('acc_none', { kind: 'backup', id: 'b2' }, 'asha')).rejects.toThrow('no account');
    });

    it('fails a change that raced another instead of undoing it', async () => {
        const table = fakeAccountsTable();
        const store = new PlanStore('accounts', table.client, () => NOW);
        await store.setSubscription(relay, paid(), 'asha');
        const results = await Promise.allSettled([
            store.setSubscription(relay, paid({ plan: 'starter' }), 'a'),
            store.setSubscription(relay, paid({ plan: 'free' }), 'b')
        ]);
        expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    });
});

describe('entitlements', () => {
    it('counts against the account and its same-kind members, and sees a change within 30 seconds', async () => {
        const table = fakeAccountsTable();
        let now = NOW;
        const store = new PlanStore('accounts', table.client, () => now);
        const plan = createEntitlements(store, 'free', () => now);
        const a = { kind: 'backup' as const, id: 'a' };
        expect(await plan.for(a)).toEqual({ quotas: PLANS.free, scope: 'a', peers: ['a'] });
        const account = await store.setSubscription(a, paid(), 'asha');
        await store.link(account.accountId, { kind: 'backup', id: 'b' }, 'asha');
        await store.link(account.accountId, { kind: 'relay', id: 'cln_1' }, 'asha');
        expect((await plan.for(a)).quotas).toEqual(PLANS.free);
        now += 30_000;
        expect(await plan.for(a)).toEqual({ quotas: PLANS.pro, scope: account.accountId, peers: ['a', 'b'] });
    });

    it('falls back to the old limits when the table cannot be read', () => {
        const plan = createEntitlements({ accountFor: async () => null }, 'free', () => NOW);
        expect(plan.fallback({ kind: 'relay', id: 'cln_1' })).toEqual({ quotas: PLANS.legacy, scope: 'cln_1', peers: ['cln_1'] });
    });
});
