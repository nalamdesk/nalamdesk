import { describe, expect, it } from 'vitest';
import { dailyLimitsFromEnv } from '../src/bootstrap.js';
import { DEFAULT_LIMITS, dailyLimits } from '../src/limits.js';
import { harness } from './helpers.js';

const env = { BOOKING_LIMITS_PARAM: '/nalamdesk/sandbox/booking/limits' };
const failing = (name: string) => ({ send: async () => { throw Object.assign(new Error('failed'), { name }); } });

describe('daily limits', () => {
    it('takes a deployment\'s values over the fallbacks, one at a time', () => {
        expect(dailyLimits('{"codesPerNumber":2,"listings":50}')).toEqual({ limits: { ...DEFAULT_LIMITS, codesPerNumber: 2, listings: 50 }, ignored: [] });
        expect(dailyLimits(undefined).limits).toEqual(DEFAULT_LIMITS);
    });

    it('keeps the fallback for anything that is not a positive whole number', () => {
        const { limits, ignored } = dailyLimits('{"codes":0,"codesPerNumber":"9","codesPerAddress":1.5,"other":3}');
        expect(limits).toEqual(DEFAULT_LIMITS);
        expect(ignored).toEqual(['codes', 'codesPerNumber', 'codesPerAddress', 'other']);
        for (const json of ['{', '[1]', 'null']) expect(dailyLimits(json).limits).toEqual(DEFAULT_LIMITS);
    });

    it('reads the parameter, which may not exist', async () => {
        expect(await dailyLimitsFromEnv(env, { send: async () => ({ Parameter: { Value: '{"codes":7}' } }) } as never)).toEqual({ ...DEFAULT_LIMITS, codes: 7 });
        expect(await dailyLimitsFromEnv(env, failing('ParameterNotFound') as never)).toEqual(DEFAULT_LIMITS);
        expect(await dailyLimitsFromEnv({}, failing('Unused') as never)).toEqual(DEFAULT_LIMITS);
        await expect(dailyLimitsFromEnv(env, failing('AccessDeniedException') as never)).rejects.toThrow('failed');
    });

    it('caps login codes at the value in force', async () => {
        const h = await harness({ limits: { ...DEFAULT_LIMITS, codesPerNumber: 1 } });
        const ask = () => h.app.request('/api/login/code', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ phone: '9876543210' }) });
        expect((await ask()).status).toBe(200);
        h.setNow(Date.parse('2027-06-01T00:00:00Z'));
        expect((await ask()).status).toBe(200);
        h.setNow(Date.parse('2027-06-01T00:01:00Z'));
        expect((await ask()).status).toBe(429);
    });
});
