import { PLAN_PRICES } from '@nalamdesk/cloud-shared';
import { describe, expect, it } from 'vitest';
import { TERMS, YEAR_MS } from '../src/purchase.js';
import { keyPair, NOW, setup } from './helpers.js';

const checkout = (cloud: ReturnType<typeof setup>, who: ReturnType<ReturnType<typeof setup>['clinic']>, plan: unknown = 'starter', extra: object = {}) =>
    cloud.call(who, 'POST', '/billing/checkout', { plan, ...extra });

describe('buying a plan', () => {
    it('makes a link for the yearly price and turns the plan on when Razorpay says it is paid', async () => {
        const cloud = setup();
        const clinic = cloud.clinic();
        const made = await checkout(cloud, clinic, 'starter', { customer: { name: 'Sunrise Clinic', email: 'not-an-email' } });
        expect(made).toMatchObject({ status: 200, body: { amount: PLAN_PRICES.starter.year, currency: 'INR', testMode: true } });
        const link = [...cloud.links.values()][0]!;
        expect(link).toMatchObject({ amount: 299_900, customer: { name: 'Sunrise Clinic' }, referenceId: made.body.orderId });
        expect(link.customer).not.toHaveProperty('email');
        expect(await cloud.account(clinic)).toBeNull(); // nothing until the money arrives

        expect((await cloud.pay(made.body.url)).status).toBe(200);
        expect(await cloud.account(clinic)).toMatchObject({ plan: 'starter', source: 'prepaid', periodEnd: NOW + YEAR_MS, graceUntil: NOW + YEAR_MS + TERMS.year.graceMs });
        const status = await cloud.call(clinic, 'GET', '/billing/plan');
        expect(status.body).toMatchObject({ plan: 'starter', paidUntil: NOW + YEAR_MS, pending: null, testMode: true, enforced: false });
        expect(status.body.payments).toEqual([{ at: NOW, plan: 'starter', period: 'year', amount: 299_900, paymentId: 'pay_plink_1', needsReview: false }]);
    });

    it('sells a month, and refuses any other length', async () => {
        const cloud = setup();
        const clinic = cloud.clinic();
        const made = await checkout(cloud, clinic, 'pro', { period: 'month' });
        expect(made.body.amount).toBe(79_900);
        expect([...cloud.links.values()][0]!.description).toBe('NalamDesk Pro plan, one month');
        await cloud.pay(made.body.url);
        expect(await cloud.account(clinic)).toMatchObject({ plan: 'pro', period: 'month', periodEnd: Date.UTC(2027, 0, 25, 6) });
        expect((await cloud.call(clinic, 'GET', '/billing/plan')).body).toMatchObject({ plan: 'pro', period: 'month' });
        expect((await checkout(cloud, clinic, 'pro', { period: 'week' })).status).toBe(400);
    });

    it('counts one payment once, however often it is reported', async () => {
        const cloud = setup();
        const clinic = cloud.clinic();
        const made = await checkout(cloud, clinic);
        await cloud.pay(made.body.url);
        await cloud.pay(made.body.url);
        await cloud.call(clinic, 'GET', '/billing/plan');
        expect((await cloud.account(clinic))!.periodEnd).toBe(NOW + YEAR_MS);
        expect((await cloud.account(clinic))!.version).toBe(1);
    });

    it('finds a payment whose webhook was lost, when the clinic looks', async () => {
        const cloud = setup();
        const clinic = cloud.clinic();
        const made = await checkout(cloud, clinic, 'pro');
        await cloud.pay(made.body.url, { webhook: false });
        const status = await cloud.call(clinic, 'GET', '/billing/plan');
        expect(status.body).toMatchObject({ plan: 'pro', pending: null });
    });

    it('tells the clinic when the last try to pay failed', async () => {
        const cloud = setup();
        const clinic = cloud.clinic();
        const made = await checkout(cloud, clinic);
        const [link] = cloud.links.values();
        link!.state.failed = { at: NOW, reason: 'Declined by the bank.' };
        const status = await cloud.call(clinic, 'GET', '/billing/plan');
        expect(status.body.pending).toMatchObject({ url: made.body.url, failed: { at: NOW, reason: 'Declined by the bank.' } });
        expect(status.body.plan).not.toBe('starter');
    });

    it('gives the same link again instead of a second one', async () => {
        const cloud = setup();
        const clinic = cloud.clinic();
        const first = await checkout(cloud, clinic);
        const again = await checkout(cloud, clinic);
        expect(again.body.url).toBe(first.body.url);
        expect(cloud.links.size).toBe(1);
        expect((await cloud.call(clinic, 'GET', '/billing/plan')).body.pending).toEqual({ url: first.body.url, plan: 'starter', period: 'year', amount: 299_900 });
        // A day later the link has lapsed, so a new one is made.
        cloud.clock.now += 24 * 3_600_000;
        expect((await checkout(cloud, clinic)).body.url).not.toBe(first.body.url);
    });

    it('makes one link when two checkouts arrive at once', async () => {
        const cloud = setup();
        const clinic = cloud.clinic();
        const both = await Promise.all([checkout(cloud, clinic), checkout(cloud, clinic, 'pro')]);
        expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
        expect(both.find((r) => r.status === 409)!.body).toEqual({ error: 'busy' });
        expect(cloud.links.size).toBe(1);
    });

    it('frees the slot at once when Razorpay fails, and keeps the earlier link findable', async () => {
        const cloud = setup();
        const clinic = cloud.clinic();
        const first = await checkout(cloud, clinic);
        cloud.provider.fail = true;
        expect((await checkout(cloud, clinic, 'pro')).status).toBe(502);
        cloud.provider.fail = false;
        expect((await checkout(cloud, clinic)).body.url).toBe(first.body.url);
    });

    it('stops after ten new links in a day', async () => {
        const cloud = setup();
        const clinic = cloud.clinic();
        for (let i = 0; i < 10; i++) expect((await checkout(cloud, clinic, i % 2 ? 'pro' : 'starter')).status).toBe(200);
        expect(await checkout(cloud, clinic, 'starter')).toMatchObject({ status: 429, body: { error: 'daily_limit' } });
    });

    it('puts a clinic\'s other identity on the same plan', async () => {
        const cloud = setup();
        const backup = cloud.clinic('backup');
        const device = cloud.clinic('relay');
        const made = await checkout(cloud, backup, 'starter', { also: cloud.proof(backup, device) });
        await cloud.pay(made.body.url);
        const account = (await cloud.account(backup))!;
        expect(account.members).toEqual([{ kind: 'backup', id: backup.memberId }, { kind: 'relay', id: device.memberId }]);
        expect((await cloud.account(device, 'relay'))!.accountId).toBe(account.accountId);
    });

    it('renews the plan the other identity already has', async () => {
        const cloud = setup();
        const backup = cloud.clinic('backup');
        const device = cloud.clinic('relay');
        await cloud.plans.setSubscription({ kind: 'relay', id: device.memberId },
            { plan: 'starter', status: 'active', source: 'prepaid', periodEnd: NOW + 86_400_000, graceUntil: NOW + 86_400_000 + TERMS.year.graceMs }, 'test');
        const made = await checkout(cloud, backup, 'starter', { also: cloud.proof(backup, device) });
        await cloud.pay(made.body.url);
        const account = (await cloud.account(backup))!;
        expect(account.periodEnd).toBe(NOW + 86_400_000 + YEAR_MS);
        expect(account.members).toHaveLength(2);
    });

    it('refuses a link proof the other key did not sign', async () => {
        const cloud = setup();
        const backup = cloud.clinic('backup');
        const device = cloud.clinic('relay');
        const forged = { ...cloud.proof(backup, device), signature: cloud.proof(backup, cloud.clinic('relay')).signature };
        expect(await checkout(cloud, backup, 'starter', { also: forged })).toMatchObject({ status: 400, body: { error: 'bad_link_proof' } });
        expect(cloud.links.size).toBe(0);
    });

    it('refuses a key that is not a current clinic\'s, a replay and an unsigned call', async () => {
        const cloud = setup();
        expect((await checkout(cloud, cloud.clinic('backup', 'revoked'))).status).toBe(401);
        const clinic = cloud.clinic();
        expect((await checkout(cloud, { ...clinic, privateKey: keyPair().privateKey })).status).toBe(401);
        let sent: Record<string, string> = {};
        await cloud.call(clinic, 'GET', '/billing/plan', undefined, (h) => { sent = { ...h }; });
        expect((await cloud.call(clinic, 'GET', '/billing/plan', undefined, (h) => Object.assign(h, sent))).body.error).toBe('replay');
        expect((await cloud.app.request('http://billing.test/billing/plan')).status).toBe(401);
    });

    it('says so when billing has no keys yet, and Razorpay is down', async () => {
        const none = setup({ keys: null });
        const clinic = none.clinic();
        expect(await checkout(none, clinic)).toMatchObject({ status: 503, body: { error: 'billing_not_configured' } });
        expect((await none.call(clinic, 'GET', '/billing/plan')).body).toMatchObject({ configured: false, plan: null });

        const down = setup();
        down.provider.fail = true;
        expect(await checkout(down, down.clinic())).toMatchObject({ status: 502, body: { error: 'razorpay_500' } });
    });

    it('refuses anything but a paid plan', async () => {
        const cloud = setup();
        for (const plan of ['free', 'legacy', 'gold', null]) {
            expect((await checkout(cloud, cloud.clinic(), plan)).status).toBe(400);
        }
    });

    it('prices both plans for the screen, with the upgrade credit', async () => {
        const cloud = setup({ floor: 'free' });
        const clinic = cloud.clinic();
        await cloud.pay((await checkout(cloud, clinic)).body.url);
        cloud.clock.now += YEAR_MS / 2;
        const { body } = await cloud.call(clinic, 'GET', '/billing/plan');
        expect(body.enforced).toBe(true);
        const offer = (plan: string, period: string) => body.offers.find((o: any) => o.plan === plan && o.period === period);
        expect(body.period).toBe('year');
        expect(offer('starter', 'year')).toMatchObject({ price: 299_900, unavailable: 'too_early' });
        expect(offer('pro', 'year')).toMatchObject({ price: 799_900, kind: 'upgrade', amount: 649_900 });
        expect(offer('pro', 'month')).toMatchObject({ price: 79_900, unavailable: 'credit_exceeds' });
        expect(offer('pro', 'year').quotas.backupStoredBytes).toBe(40 * 1024 ** 3);
    });
});

describe('the webhook', () => {
    it('ignores a bad signature', async () => {
        const cloud = setup();
        const clinic = cloud.clinic();
        const made = await checkout(cloud, clinic);
        expect((await cloud.pay(made.body.url, { secret: 'someone-else' })).status).toBe(401);
        expect(await cloud.account(clinic)).toBeNull();
    });

    it('holds back a short payment for a person', async () => {
        const cloud = setup();
        const clinic = cloud.clinic();
        const made = await checkout(cloud, clinic, 'pro');
        await cloud.pay(made.body.url, { amount: 100 });
        expect(await cloud.account(clinic)).toBeNull();
        expect(cloud.logs.at(-1)).toMatchObject({ code: 'needs_review' });
    });

    it('raises a refund for a person and answers events it does not use', async () => {
        const cloud = setup();
        expect((await cloud.webhook({ event: 'refund.processed', payload: { refund: { entity: { payment_id: 'pay_9' } } } })).status).toBe(200);
        expect(cloud.logs.at(-1)).toMatchObject({ code: 'needs_review', paymentId: 'pay_9' });
        expect((await cloud.webhook({ event: 'order.paid' })).body).toEqual({ ok: true });
        expect((await cloud.webhook({ event: 'payment_link.paid', payload: { payment_link: { entity: { id: 'plink_x', reference_id: 'ord_none' } } } })).status).toBe(200);
    });

    it('answers 503 until the webhook secret is set', async () => {
        const cloud = setup({ keys: { keyId: 'rzp_test_1', keySecret: 's' } });
        expect((await cloud.webhook({ event: 'payment_link.paid' })).status).toBe(503);
    });
});
