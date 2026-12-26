import * as crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { parameterKeys } from '../src/keys.js';
import { razorpay, validWebhook } from '../src/razorpay.js';

const keys = { keyId: 'rzp_test_abc', keySecret: 'secret' };

describe('Razorpay', () => {
    it('asks for a payment link with basic auth, in paise and seconds', async () => {
        let seen: { url: string; init: RequestInit } | undefined;
        const fetchFn = (async (url: string, init: RequestInit) => {
            seen = { url, init };
            return new Response(JSON.stringify({ id: 'plink_1', short_url: 'https://rzp.io/i/x' }));
        }) as unknown as typeof fetch;
        const link = await razorpay(fetchFn).createLink(keys, { amount: 299_900, referenceId: 'ord_1', description: 'd', expiresAt: 1_800_000_000_000 });
        expect(link).toEqual({ id: 'plink_1', url: 'https://rzp.io/i/x' });
        expect(seen!.url).toBe('https://api.razorpay.com/v1/payment_links');
        expect((seen!.init.headers as any).authorization).toBe(`Basic ${Buffer.from('rzp_test_abc:secret').toString('base64')}`);
        expect(JSON.parse(String(seen!.init.body))).toMatchObject({ amount: 299_900, currency: 'INR', reference_id: 'ord_1', expire_by: 1_800_000_000, notify: { sms: false, email: false }, options: { checkout: { name: 'NalamDesk' } } });
    });

    it('reads the captured payment off a link, and keeps error text out', async () => {
        const ok = (async () => new Response(JSON.stringify({ status: 'paid', amount_paid: 100, currency: 'INR', reference_id: 'ord_1', payments: [{ payment_id: 'pay_1', status: 'captured' }] }))) as unknown as typeof fetch;
        expect(await razorpay(ok).fetchLink(keys, 'plink_1')).toEqual({ status: 'paid', amountPaid: 100, currency: 'INR', referenceId: 'ord_1', paymentId: 'pay_1' });
        const bad = (async () => new Response('{"error":{"description":"echoes the request"}}', { status: 400 })) as unknown as typeof fetch;
        await expect(razorpay(bad).fetchLink(keys, 'plink_1')).rejects.toThrow(/^razorpay_400$/);
    });

    it('says when the latest try on an unpaid link failed', async () => {
        const items = [{ status: 'created', created_at: 10 }];
        const fetchFn = (async (url: string) => new Response(JSON.stringify(url.endsWith('/orders/order_1/payments')
            ? { items }
            : { status: 'created', amount_paid: 0, currency: 'INR', reference_id: 'ord_1', order_id: 'order_1' }))) as unknown as typeof fetch;
        const read = async () => (await razorpay(fetchFn).fetchLink(keys, 'plink_1')).failed;
        expect(await read()).toBeUndefined();
        items.push({ status: 'failed', created_at: 20, error_description: 'Declined by the bank.' } as any);
        expect(await read()).toEqual({ at: 20_000, reason: 'Declined by the bank.' });
        // A later try that is still going replaces the failure.
        items.push({ status: 'created', created_at: 30 });
        expect(await read()).toBeUndefined();
    });

    it('checks the webhook signature over the raw body', () => {
        const body = Buffer.from('{"a": 1}');
        const signature = crypto.createHmac('sha256', 's').update(body).digest('hex');
        expect(validWebhook(body, signature, 's')).toBe(true);
        expect(validWebhook(Buffer.from('{"a":1}'), signature, 's')).toBe(false);
        expect(validWebhook(body, 'zz', 's')).toBe(false);
    });
});

describe('keys from Parameter Store', () => {
    const names = { keyId: '/id', keySecret: '/secret', webhookSecret: '/hook' };
    const store = (values: Record<string, string>) => ({
        send: async () => ({ Parameters: Object.entries(values).map(([Name, Value]) => ({ Name, Value })) })
    }) as any;

    it('answers null until they are made', async () => {
        expect(await parameterKeys(names, false, store({}))()).toBeNull();
    });

    it('takes a live key only in production', async () => {
        const live = store({ '/id': 'rzp_live_1', '/secret': 's' });
        expect(await parameterKeys(names, false, live)()).toBeNull();
        expect(await parameterKeys(names, true, live)()).toEqual({ keyId: 'rzp_live_1', keySecret: 's' });
    });

    it('takes a test key only outside production', async () => {
        const test = store({ '/id': 'rzp_test_1', '/secret': 's' });
        expect(await parameterKeys(names, true, test)()).toBeNull();
        expect(await parameterKeys(names, false, test)()).toEqual({ keyId: 'rzp_test_1', keySecret: 's' });
    });

    it('re-reads after five minutes, so a changed account is picked up', async () => {
        const values = { '/id': 'rzp_test_1', '/secret': 's', '/hook': 'h' };
        let now = 0;
        const read = parameterKeys(names, false, { send: async () => ({ Parameters: Object.entries(values).map(([Name, Value]) => ({ Name, Value })) }) } as any, () => now);
        expect((await read())!.keyId).toBe('rzp_test_1');
        values['/id'] = 'rzp_test_2';
        now += 299_000;
        expect((await read())!.keyId).toBe('rzp_test_1');
        now += 2_000;
        expect((await read())!.keyId).toBe('rzp_test_2');
    });
});
