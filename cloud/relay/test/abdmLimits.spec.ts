import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { PLANS } from '@nalamdesk/cloud-shared';
import { describe, expect, it } from 'vitest';
import { ABDM_LIMITS, DynamoClinicQuota, istDay, secondsUntilIstMidnight } from '../src/abdmLimits.js';
import { CLINIC_ID, harness, HIP_ID, plansWith } from './helpers.js';

const signedHeaders = { 'content-type': 'application/json', 'x-hip-id': HIP_ID, 'x-nd-device': 'dev-1', 'x-nd-signature': 'sig' };
const ABHA_PATH = '/abdm/abha/v3/enrollment/request/otp';
const call = (h: Awaited<ReturnType<typeof harness>>, path = ABHA_PATH) =>
    h.app.request(path, { method: 'POST', headers: signedHeaders, body: '{}' });

/** A quota held in memory, counting the way DynamoClinicQuota does. */
function memoryQuota(cap: number, fail = false) {
    const counts = new Map<string, number>();
    return {
        counts,
        async take(clinicId: string, nowMs: number) {
            if (fail) throw new Error('dynamo down');
            const key = `${clinicId}#${istDay(nowMs)}`;
            const used = counts.get(key) ?? 0;
            if (used >= cap) return false;
            counts.set(key, used + 1);
            return true;
        }
    };
}

describe('ABDM limits', () => {
    it('are tight enough to protect the shared client ID', () => {
        expect(ABDM_LIMITS).toEqual({ perDevicePerSecond: 2, perDeviceBurst: 10 });
        expect(PLANS.legacy.abdmCallsPerDay).toBe(2000);
    });

    describe('per device', () => {
        it('lets a burst of 10 through, then answers 429 with Retry-After, without calling ABDM', async () => {
            let now = 1_800_000_000_000;
            const h = await harness({ nowMs: () => now });
            for (let i = 0; i < ABDM_LIMITS.perDeviceBurst; i++) expect((await call(h)).status).toBe(200);
            const refused = await call(h);
            expect(refused.status).toBe(429);
            expect(await refused.json()).toEqual({ error: 'rate_limited' });
            expect(refused.headers.get('retry-after')).toBe('1');
            expect(h.upstreamCalls).toHaveLength(ABDM_LIMITS.perDeviceBurst);
            expect(h.logs.at(-1)).toMatchObject({ route: 'proxy', status: 429, code: 'rate_limited', hipId: HIP_ID });
        });

        it('refills at 2 calls a second', async () => {
            let now = 1_800_000_000_000;
            const h = await harness({ nowMs: () => now });
            for (let i = 0; i < ABDM_LIMITS.perDeviceBurst; i++) await call(h);
            expect((await call(h)).status).toBe(429);
            now += 1000;
            expect((await call(h)).status).toBe(200);
            expect((await call(h)).status).toBe(200);
            expect((await call(h)).status).toBe(429);
        });

        it('keeps one bucket per device', async () => {
            let now = 1_800_000_000_000;
            const h = await harness({ nowMs: () => now });
            for (let i = 0; i < ABDM_LIMITS.perDeviceBurst; i++) await call(h);
            expect((await call(h)).status).toBe(429);
            h.setAuth({ ok: true, deviceId: 'dev-2', clinicId: 'clinic-2', hipId: HIP_ID });
            expect((await call(h)).status).toBe(200);
        });

        it('does not spend tokens on refused paths or failed device checks', async () => {
            const now = 1_800_000_000_000;
            const h = await harness({ nowMs: () => now });
            for (let i = 0; i < 20; i++) await call(h, '/abdm/gateway/gateway/v3/bridge/url');
            expect((await call(h)).status).toBe(200);
            h.setAuth({ ok: false, status: 401, code: 'bad_signature' });
            for (let i = 0; i < 20; i++) expect((await call(h)).status).toBe(401);
        });
    });

    describe('per clinic per day', () => {
        it('refuses once the clinic has spent its quota, until IST midnight', async () => {
            // 2026-12-12 23:00 IST is 17:30 UTC.
            let now = Date.UTC(2026, 11, 12, 17, 30);
            const quota = memoryQuota(3);
            const h = await harness({ nowMs: () => now, clinicQuota: quota });
            for (let i = 0; i < 3; i++) expect((await call(h)).status).toBe(200);
            const refused = await call(h);
            expect(refused.status).toBe(429);
            expect(await refused.json()).toEqual({ error: 'daily_quota_exceeded' });
            expect(refused.headers.get('retry-after')).toBe(String(3600));
            expect(h.upstreamCalls).toHaveLength(3);
            expect(h.logs.at(-1)).toMatchObject({ status: 429, code: 'daily_quota_exceeded' });

            now += 3600 * 1000; // midnight IST: a new day
            expect((await call(h)).status).toBe(200);
            expect(quota.counts.get(`${CLINIC_ID}#2026-12-13`)).toBe(1);
        });

        it('keeps calling ABDM when the counter is unavailable, and logs it', async () => {
            const h = await harness({ clinicQuota: memoryQuota(0, true) });
            expect((await call(h)).status).toBe(200);
            expect(h.logs.some((entry) => entry.code === 'quota_unavailable')).toBe(true);
        });

        it('does not count calls the device bucket refused', async () => {
            const now = 1_800_000_000_000;
            const quota = memoryQuota(1000);
            const h = await harness({ nowMs: () => now, clinicQuota: quota });
            for (let i = 0; i < 15; i++) await call(h);
            expect([...quota.counts.values()]).toEqual([ABDM_LIMITS.perDeviceBurst]);
        });
    });

    describe('by plan (#403)', () => {
        const addon = { accountId: 'acc_1', members: [], plan: 'free', addons: ['abdm'], status: 'active', source: 'manual' };

        it('refuses a clinic without ABDM once plans are enforced, without counting or calling ABDM', async () => {
            const quota = memoryQuota(1000);
            const h = await harness({ clinicQuota: quota, plans: plansWith(null, 'free') });
            const refused = await call(h);
            expect(refused.status).toBe(402);
            expect(await refused.json()).toEqual({ error: 'plan_required' });
            expect(h.upstreamCalls).toHaveLength(0);
            expect(quota.counts.size).toBe(0);
            expect(h.logs.at(-1)).toMatchObject({ status: 402, code: 'plan_required' });
        });

        it('counts an add-on clinic against the add-on\'s cap', async () => {
            const taken: [string, number][] = [];
            const h = await harness({
                clinicQuota: { take: async (scope, _now, cap) => { taken.push([scope, cap]); return true; } },
                plans: plansWith(addon, 'free')
            });
            expect((await call(h)).status).toBe(200);
            expect(taken).toEqual([[CLINIC_ID, 2000]]);
        });

        it('keeps a clinic without an account on the old limit until enforcement', async () => {
            const taken: [string, number][] = [];
            const h = await harness({ clinicQuota: { take: async (scope, _now, cap) => { taken.push([scope, cap]); return true; } } });
            expect((await call(h)).status).toBe(200);
            expect(taken).toEqual([[CLINIC_ID, 2000]]);
        });

        it('keeps calling ABDM when the account cannot be read, and logs it', async () => {
            const plans = plansWith(null, 'free');
            const h = await harness({ plans: { fallback: plans.fallback, for: async () => { throw new Error('dynamo down'); } } });
            expect((await call(h)).status).toBe(200);
            expect(h.logs.some((entry) => entry.code === 'quota_unavailable')).toBe(true);
        });
    });

    describe('IST days', () => {
        it('turns over at 18:30 UTC', () => {
            expect(istDay(Date.UTC(2026, 11, 12, 18, 29, 59))).toBe('2026-12-12');
            expect(istDay(Date.UTC(2026, 11, 12, 18, 30))).toBe('2026-12-13');
            expect(secondsUntilIstMidnight(Date.UTC(2026, 11, 12, 18, 29, 59))).toBe(1);
            expect(secondsUntilIstMidnight(Date.UTC(2026, 11, 12, 18, 30))).toBe(86_400);
        });
    });

    describe('DynamoClinicQuota', () => {
        it('takes the account\'s other clinics out of the cap, without moving this clinic\'s own counter', async () => {
            const sent: any[] = [];
            const spent: Record<string, string> = { cln_2: '1500' };
            const quota = new DynamoClinicQuota('nonces', {
                client: {
                    send: async (command: any) => {
                        sent.push(command.input);
                        if (command.input.UpdateExpression) return {};
                        const id = command.input.Key.nonceKey.S.split('#')[2];
                        return { Item: { hits: { N: spent[id] } } };
                    }
                } as any
            });
            expect(await quota.take('cln_1', 0, 2000, ['cln_1', 'cln_2'])).toBe(true);
            expect(sent.at(-1)).toMatchObject({ Key: { nonceKey: { S: 'rl#abdm-clinic#cln_1#1970-01-01' } }, ExpressionAttributeValues: { ':cap': { N: '500' } } });
            spent.cln_2 = '2000';
            expect(await quota.take('cln_1', 0, 2000, ['cln_1', 'cln_2'])).toBe(false);
        });

        it('counts with a conditional update in the nonces table, keyed by clinic and IST day', async () => {
            const sent: any[] = [];
            const quota = new DynamoClinicQuota('nonces', { client: { send: async (command: any) => { sent.push(command.input); return {}; } } as any });
            const now = Date.UTC(2026, 11, 12, 18, 45);
            expect(await quota.take('cln_1', now, 2000)).toBe(true);
            expect(sent[0]).toMatchObject({
                TableName: 'nonces',
                Key: { nonceKey: { S: 'rl#abdm-clinic#cln_1#2026-12-13' } },
                UpdateExpression: 'ADD hits :one SET expiresAt = if_not_exists(expiresAt, :ttl)',
                ConditionExpression: 'attribute_not_exists(hits) OR hits < :cap',
                ExpressionAttributeValues: { ':one': { N: '1' }, ':cap': { N: '2000' } }
            });
            expect(Number(sent[0].ExpressionAttributeValues[':ttl'].N)).toBe(Math.ceil((now + 2 * 86_400_000) / 1000));
        });

        it('answers false when the cap condition fails, and passes other errors on', async () => {
            const refusing = new DynamoClinicQuota('nonces', {
                client: { send: async () => { throw new ConditionalCheckFailedException({ message: 'no', $metadata: {} }); } } as any
            });
            expect(await refusing.take('cln_1', 0, 2000)).toBe(false);
            const broken = new DynamoClinicQuota('nonces', { client: { send: async () => { throw new Error('throttled'); } } as any });
            await expect(broken.take('cln_1', 0, 2000)).rejects.toThrow('throttled');
        });
    });
});
