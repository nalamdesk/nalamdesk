import * as crypto from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { SignedCloudClient } from './SignedCloudClient';

function client() {
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 202 }));
    const { privateKey } = crypto.generateKeyPairSync('ed25519');
    const cloud = new SignedCloudClient({
        baseUrl: () => 'https://relay.test',
        identity: () => ({ deviceId: 'dev_1', hipId: 'IN3310000001', privateKey }),
        fetchFn: fetchFn as unknown as typeof fetch,
        nowMs: () => Date.parse('2026-10-20T10:00:00Z')
    });
    return { cloud, fetchFn };
}

describe('SignedCloudClient ABDM headers', () => {
    it('passes on the REQUEST-ID and link token, and nothing else', async () => {
        const { cloud, fetchFn } = client();
        await cloud.signed('relay', 'POST', '/abdm/gateway/consent/v3/fetch', { consentId: 'a' }, {
            hipId: 'IN3310000001',
            headers: { 'request-id': 'req-1', 'x-link-token': 'tok', authorization: 'Bearer nope' } as any
        });
        const headers = (fetchFn.mock.calls[0] as any)[1].headers as Record<string, string>;
        expect(headers['request-id']).toBe('req-1');
        expect(headers['x-link-token']).toBe('tok');
        expect(headers.authorization).toBeUndefined();
        expect(headers['x-hip-id']).toBe('IN3310000001');
    });

    it('drops a header value that could split the request', async () => {
        const { cloud, fetchFn } = client();
        await cloud.signed('relay', 'POST', '/abdm/gateway/consent/v3/fetch', {}, { headers: { 'request-id': 'a\r\nx: y' } });
        const headers = (fetchFn.mock.calls[0] as any)[1].headers as Record<string, string>;
        expect(headers['request-id']).toBeUndefined();
    });

    it('passes on the ABHA transaction and patient token headers', async () => {
        const { cloud, fetchFn } = client();
        await cloud.signed('relay', 'GET', '/abdm/abha/v3/profile/account/abha-card', undefined, {
            headers: { 'transaction_id': 'txn-1', 'x-token': 'Bearer a.b.c' }
        });
        const headers = (fetchFn.mock.calls[0] as any)[1].headers as Record<string, string>;
        expect(headers['transaction_id']).toBe('txn-1');
        expect(headers['x-token']).toBe('Bearer a.b.c');
    });

    it('drops a header value with leading or trailing spaces', async () => {
        const { cloud, fetchFn } = client();
        await cloud.signed('relay', 'GET', '/abdm/abha/v3/profile/account', undefined, { headers: { 'x-token': ' Bearer a ' } });
        const headers = (fetchFn.mock.calls[0] as any)[1].headers as Record<string, string>;
        expect(headers['x-token']).toBeUndefined();
    });
});

describe('SignedCloudClient binary answers', () => {
    it('accepts an image as well as JSON, or ABDM refuses the ABHA card with 406', async () => {
        const { cloud, fetchFn } = client();
        await cloud.signed('relay', 'GET', '/abdm/abha/v3/phr/web/login/profile/abha/phr-card', undefined, {});
        const accept = (fetchFn.mock.calls[0] as any[])[1].headers.accept;
        expect(accept).toBe('application/json, */*;q=0.8');
    });

    it('returns an image or PDF body as base64 with its content type', async () => {
        const { cloud, fetchFn } = client();
        fetchFn.mockResolvedValueOnce(new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), { status: 200, headers: { 'content-type': 'image/png' } }));
        const res = await cloud.signed('relay', 'GET', '/abdm/abha/v3/profile/account/abha-card', undefined, {});
        expect(res).toEqual({ status: 200, body: { contentType: 'image/png', base64: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64') } });
    });
});

describe('SignedCloudClient relay throttling', () => {
    function throttled(responses: Array<() => Response>, audience: 'relay' | 'booking' = 'relay') {
        const { privateKey } = crypto.generateKeyPairSync('ed25519');
        let inFlight = 0;
        let peak = 0;
        const gates: Array<() => void> = [];
        const fetchFn = vi.fn(async () => {
            inFlight++;
            peak = Math.max(peak, inFlight);
            await new Promise<void>((resolve) => gates.push(resolve));
            inFlight--;
            const next = responses.shift();
            return next ? next() : new Response(JSON.stringify({ ok: true }), { status: 200 });
        });
        const sleep = vi.fn(async (_ms: number) => undefined);
        const cloud = new SignedCloudClient({
            baseUrl: () => 'https://relay.test',
            identity: () => ({ deviceId: 'dev_1', hipId: 'IN3310000001', privateKey }),
            fetchFn: fetchFn as unknown as typeof fetch,
            nowMs: () => Date.parse('2026-10-20T10:00:00Z'),
            sleep
        });
        const release = async () => {
            // Let queued tasks reach fetch, then open every gate seen so far.
            for (let i = 0; i < 5; i++) await Promise.resolve();
            gates.splice(0).forEach((open) => open());
            for (let i = 0; i < 5; i++) await Promise.resolve();
        };
        return { cloud, fetchFn, sleep, release, peak: () => peak, audience };
    }

    async function drain(release: () => Promise<void>, done: Promise<unknown>) {
        let finished = false;
        void done.finally(() => { finished = true; });
        for (let i = 0; i < 50 && !finished; i++) await release();
        return done;
    }

    it('sends at most two relay calls at once and queues the rest in order', async () => {
        const t = throttled([]);
        const calls = [1, 2, 3, 4, 5].map((n) => t.cloud.signed('relay', 'GET', `/abdm/abha/v3/x${n}`));
        await Promise.resolve();
        await Promise.resolve();
        expect(t.fetchFn).toHaveBeenCalledTimes(2);
        const results = await drain(t.release, Promise.all(calls));
        expect(results).toHaveLength(5);
        expect(t.peak()).toBe(2);
        const urls = t.fetchFn.mock.calls.map((call: any[]) => String(call[0]));
        expect(urls).toEqual([1, 2, 3, 4, 5].map((n) => `https://relay.test/abdm/abha/v3/x${n}`));
    });

    it('does not queue booking calls behind the relay limit', async () => {
        const t = throttled([]);
        const calls = [1, 2, 3].map(() => t.cloud.signed('booking', 'GET', '/clinic/requests'));
        for (let i = 0; i < 5; i++) await Promise.resolve();
        expect(t.fetchFn).toHaveBeenCalledTimes(3);
        await drain(t.release, Promise.all(calls));
    });

    it('frees the slot when a call fails, so later calls still run', async () => {
        const t = throttled([]);
        t.fetchFn.mockRejectedValueOnce(new Error('socket hang up'));
        const failed = t.cloud.signed('relay', 'GET', '/abdm/abha/v3/a');
        const others = [t.cloud.signed('relay', 'GET', '/abdm/abha/v3/b'), t.cloud.signed('relay', 'GET', '/abdm/abha/v3/c')];
        await expect(failed).rejects.toThrow('Could not reach NalamDesk Cloud');
        const results = await drain(t.release, Promise.all(others));
        expect(results.map((r) => r.status)).toEqual([200, 200]);
    });

    it('retries a rate-limited call once after Retry-After, signed afresh', async () => {
        const t = throttled([
            () => new Response(JSON.stringify({ error: 'rate_limited' }), { status: 429, headers: { 'retry-after': '2' } }),
            () => new Response(JSON.stringify({ ok: true }), { status: 200 })
        ]);
        const res = await drain(t.release, t.cloud.signed('relay', 'POST', '/abdm/abha/v3/enrollment/request/otp', { a: 1 }));
        expect(res).toEqual({ status: 200, body: { ok: true } });
        expect(t.sleep).toHaveBeenCalledWith(2000);
        expect(t.fetchFn).toHaveBeenCalledTimes(2);
        const nonce = (n: number) => (t.fetchFn.mock.calls[n] as any[])[1].headers;
        expect(nonce(0)).not.toEqual(nonce(1));
    });

    it('waits one second when a 429 has no Retry-After, and caps long waits at five', async () => {
        const t = throttled([
            () => new Response('', { status: 429 }),
            () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
            () => new Response(JSON.stringify({ error: 'rate_limited' }), { status: 429, headers: { 'retry-after': '120' } }),
            () => new Response(JSON.stringify({ ok: true }), { status: 200 })
        ]);
        await drain(t.release, t.cloud.signed('relay', 'GET', '/abdm/abha/v3/a'));
        await drain(t.release, t.cloud.signed('relay', 'GET', '/abdm/abha/v3/b'));
        expect(t.sleep.mock.calls.map((c) => c[0])).toEqual([1000, 5000]);
    });

    it('gives up after one retry and returns the second 429', async () => {
        const t = throttled([
            () => new Response(JSON.stringify({ error: 'rate_limited' }), { status: 429, headers: { 'retry-after': '1' } }),
            () => new Response(JSON.stringify({ error: 'rate_limited' }), { status: 429, headers: { 'retry-after': '1' } })
        ]);
        const res = await drain(t.release, t.cloud.signed('relay', 'GET', '/abdm/abha/v3/a'));
        expect(res).toEqual({ status: 429, body: { error: 'rate_limited' } });
        expect(t.fetchFn).toHaveBeenCalledTimes(2);
    });

    it('does not retry a spent daily quota', async () => {
        const t = throttled([
            () => new Response(JSON.stringify({ error: 'daily_quota_exceeded' }), { status: 429, headers: { 'retry-after': '3600' } })
        ]);
        const res = await drain(t.release, t.cloud.signed('relay', 'GET', '/abdm/abha/v3/a'));
        expect(res).toEqual({ status: 429, body: { error: 'daily_quota_exceeded' } });
        expect(t.sleep).not.toHaveBeenCalled();
        expect(t.fetchFn).toHaveBeenCalledTimes(1);
    });

    it('does not hold a slot while waiting to retry', async () => {
        const t = throttled([
            () => new Response(JSON.stringify({ error: 'rate_limited' }), { status: 429 })
        ]);
        let wake: () => void = () => undefined;
        t.sleep.mockImplementationOnce(() => new Promise<undefined>((resolve) => { wake = () => resolve(undefined); }));
        const first = t.cloud.signed('relay', 'GET', '/abdm/abha/v3/a');
        await t.release(); // first call answers 429 and starts waiting
        const second = t.cloud.signed('relay', 'GET', '/abdm/abha/v3/b');
        const third = t.cloud.signed('relay', 'GET', '/abdm/abha/v3/c');
        for (let i = 0; i < 5; i++) await Promise.resolve();
        expect(t.fetchFn).toHaveBeenCalledTimes(3);
        await drain(t.release, Promise.all([second, third]));
        wake();
        const res = await drain(t.release, first);
        expect(res.status).toBe(200);
    });
});
