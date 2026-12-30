import { describe, expect, it } from 'vitest';
import { LOGIN_POLICY } from '../src/login.js';
import { CLINIC_ID, harness, newRef, NOW, phoneDigest, TOMORROW } from './helpers.js';

const PHONE = '9876543210';
type H = Awaited<ReturnType<typeof harness>>;

const send = (h: H, path: string, body: unknown, headers: Record<string, string> = {}) =>
    h.app.request(path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

const askCode = (h: H, phone = PHONE, address = '10.0.0.1') => send(h, '/api/login/code', { phone }, { 'x-forwarded-for': `6.6.6.6, ${address}` });

async function logIn(h: H, phone = PHONE, refs: string[] = []) {
    expect((await askCode(h, phone)).status).toBe(200);
    const response = await send(h, '/api/login', { phone, code: h.sent.at(-1)!.code, refs });
    expect(response.status).toBe(200);
    return response.headers.get('set-cookie')!.split(';')[0] as string;
}

const visits = async (h: H, cookie: string) => (await (await h.app.request('/api/me', { headers: { cookie } })).json()) as { visits?: any[]; error?: string };

describe('patient login', () => {
    it('sends a code and opens a session in a locked-down cookie', async () => {
        const h = await harness();
        await askCode(h, '+91 98765 43210');
        expect(h.sent).toEqual([{ number: PHONE, code: expect.stringMatching(/^\d{6}$/) }]);
        const response = await send(h, '/api/login', { phone: PHONE, code: h.sent[0]!.code });
        const cookie = response.headers.get('set-cookie')!;
        for (const part of ['__Host-nb_session=', 'HttpOnly', 'Secure', 'SameSite=Strict', 'Path=/']) expect(cookie).toContain(part);
        expect(await visits(h, cookie.split(';')[0]!)).toEqual({ visits: [] });
        // Nothing kept or logged holds the number.
        const kept = JSON.stringify([[...h.accounts.identities], [...h.accounts.accounts].map(([id, logins]) => [id, [...logins]]), [...h.accounts.sessions], [...h.accounts.counts], h.logs]);
        expect(kept).not.toContain(PHONE);
        expect(kept).not.toContain(phoneDigest(PHONE));
    });

    it('refuses numbers that are not Indian mobiles, and anything that is not JSON', async () => {
        const h = await harness();
        for (const phone of ['044 5550 0142', '12345', 'abc', '+1 415 555 0100 22']) expect((await askCode(h, phone)).status).toBe(400);
        const form = await h.app.request('/api/login/code', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify({ phone: PHONE }) });
        expect(form.status).toBe(400);
        expect(h.sent).toEqual([]);
    });

    it('allows five wrong codes, then none, not even the right one', async () => {
        const h = await harness();
        await askCode(h);
        const { code } = h.sent[0]!;
        const wrong = code === '000000' ? '111111' : '000000';
        for (let i = 0; i < 5; i++) expect((await send(h, '/api/login', { phone: PHONE, code: wrong })).status).toBe(403);
        expect((await send(h, '/api/login', { phone: PHONE, code })).status).toBe(410);
    });

    it('uses a code once, and not after ten minutes', async () => {
        const h = await harness();
        await askCode(h);
        const { code } = h.sent[0]!;
        expect((await send(h, '/api/login', { phone: PHONE, code })).status).toBe(200);
        expect((await send(h, '/api/login', { phone: PHONE, code })).status).toBe(410);
        h.setNow(NOW + 60_000);
        await askCode(h);
        h.setNow(NOW + 60_000 + LOGIN_POLICY.codeTtlMs);
        expect((await send(h, '/api/login', { phone: PHONE, code: h.sent[1]!.code })).status).toBe(410);
    });

    it('limits how often codes go out, per number and per address', async () => {
        const h = await harness();
        expect((await askCode(h)).status).toBe(200);
        expect(await (await askCode(h)).json()).toEqual({ error: 'wait' });
        for (let i = 1; i <= 4; i++) {
            h.setNow(NOW + i * 31_000);
            expect((await askCode(h)).status).toBe(200);
        }
        h.setNow(NOW + 200_000);
        expect((await askCode(h)).status).toBe(429);
        expect(h.sent).toHaveLength(5);
        // Seven tries so far from this address: three more numbers, then no more.
        for (const n of [1, 2, 3]) expect((await askCode(h, `987654321${n}`)).status).toBe(200);
        expect((await askCode(h, '9876543214')).status).toBe(429);
        expect((await askCode(h, '9876543214', '10.0.0.2')).status).toBe(200);
    });

    it('says so when the SMS cannot be sent', async () => {
        const h = await harness();
        h.failSms();
        const response = await askCode(h);
        expect(response.status).toBe(503);
        expect(h.accounts.codes.size).toBe(0);
    });

    it('keeps visits booked after logging in, with what became of them', async () => {
        const h = await harness();
        const cookie = await logIn(h);
        const ref = newRef();
        await h.book({ ref, phone: PHONE });
        expect((await visits(h, cookie)).visits).toEqual([expect.objectContaining({
            ref, clinicId: CLINIC_ID, clinicName: 'Arogya Clinic', status: 'Requested', date: TOMORROW, time: '10:00'
        })]);
        await h.clinicCall('POST', `/api/clinic/bookings/${ref}/decision`, { decision: 'accepted', visit: { date: TOMORROW, time: '10:30' } });
        expect((await visits(h, cookie)).visits![0]).toMatchObject({ status: 'Accepted', time: '10:30' });
    });

    it('keeps nothing for a number that never logged in', async () => {
        const h = await harness();
        const ref = newRef();
        await h.book({ ref, phone: PHONE });
        expect(h.accounts.kept.size).toBe(0);
        expect((await h.bookings.get(ref))!.accountId).toBeUndefined();
    });

    it('brings this device’s earlier visits along, only if booked with that number', async () => {
        const h = await harness();
        const mine = { ref: newRef() };
        const other = { ref: newRef() };
        await h.book({ ...mine, phone: PHONE, slotId: `${TOMORROW}T10:00` });
        await h.book({ ...other, phone: '9000000000', slotId: `${TOMORROW}T10:30` });
        const cookie = await logIn(h, PHONE, [mine.ref, other.ref, 'junk']);
        expect((await visits(h, cookie)).visits!.map((v) => v.ref)).toEqual([mine.ref]);
    });

    it('logs out', async () => {
        const h = await harness();
        const cookie = await logIn(h);
        const response = await send(h, '/api/logout', {}, { cookie });
        expect(response.headers.get('set-cookie')).toContain('Max-Age=0');
        expect((await visits(h, cookie)).error).toBe('logged_out');
    });

    it('deletes the history and logs out every device, for good', async () => {
        const h = await harness();
        const first = await logIn(h);
        h.setNow(NOW + 60_000);
        const second = await logIn(h);
        const ref = newRef();
        await h.book({ ref, phone: PHONE });
        expect((await send(h, '/api/me/delete', {}, { cookie: first })).status).toBe(400);
        expect((await send(h, '/api/me/delete', { confirm: true }, { cookie: first })).status).toBe(200);
        expect(h.accounts.kept.size).toBe(0);
        expect((await visits(h, second)).error).toBe('logged_out');
        // The clinic can still answer the visit; nothing is written back.
        await h.clinicCall('POST', `/api/clinic/bookings/${ref}/decision`, { decision: 'accepted' });
        expect(h.accounts.kept.size).toBe(0);
        h.setNow(NOW + 120_000);
        expect((await visits(h, await logIn(h))).visits).toEqual([]);
    });

    it('has no login routes when nothing can send codes', async () => {
        const h = await harness({ login: undefined });
        expect((await h.app.request('/api/me')).status).toBe(404);
        expect((await askCode(h)).status).toBe(404);
    });
});
