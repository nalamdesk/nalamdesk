import { describe, expect, it } from 'vitest';
import { POLICY, visitExpiry } from '../src/app.js';
import { slugify } from '../src/validate.js';
import { CLINIC_ID, harness, newRef, NOW, TODAY, TOMORROW } from './helpers.js';

type Harness = Awaited<ReturnType<typeof harness>>;

const list = (h: Harness, extra: Record<string, unknown> = {}) =>
    h.clinicCall('PUT', '/api/clinic/listing', { name: 'Arogya Family Clinic', city: 'Chennai', sealingPublicKey: h.clinic.publicRaw, ...extra });
const as = (h: Harness, clinicId: string) => h.setAuth({ ok: true, deviceId: `dev-${clinicId}`, clinicId, hipId: 'IN2' });
const page = async (h: Harness, slug: string) => {
    const res = await h.app.request(`/api/clinics/${slug}`);
    return { status: res.status, clinic: (await res.json()).clinic };
};

describe('the clinic page', () => {
    const details = {
        doctor: 'Dr. Priya Raman',
        address: '12, 2nd Main Road, Adyar, Chennai',
        phone: '044 5550 0142',
        hours: [[['09:00', '12:30'], ['17:00', '19:30']], [], [], [], [], [], []]
    };

    it('gets an address from the clinic name and shows what the clinic filled in', async () => {
        const h = await harness();
        expect(await (await list(h, details)).json()).toMatchObject({ slug: 'arogya-family-clinic' });
        const found = await page(h, 'arogya-family-clinic');
        expect(found.status).toBe(200);
        expect(found.clinic).toMatchObject({ clinicId: CLINIC_ID, slug: 'arogya-family-clinic', ...details });
        expect(found.clinic.next).toHaveLength(3);
        // The ID works too, for a link made before the clinic had a slug.
        expect((await page(h, CLINIC_ID)).status).toBe(200);
    });

    it('keeps details and address when an older desktop lists again, and clears what is sent empty', async () => {
        const h = await harness();
        await list(h, details);
        await list(h, { name: 'Arogya Clinic Adyar' });
        expect((await page(h, 'arogya-family-clinic')).clinic).toMatchObject({ name: 'Arogya Clinic Adyar', doctor: details.doctor, hours: details.hours });
        await list(h, { doctor: '', phone: ' ' });
        const cleared = (await page(h, 'arogya-family-clinic')).clinic;
        expect(cleared.doctor).toBeUndefined();
        expect(cleared.phone).toBeUndefined();
        expect(cleared.address).toBe(details.address);
    });

    it('gives a second clinic of the same name its own address', async () => {
        const h = await harness();
        await list(h);
        as(h, 'clinic-2');
        expect(await (await list(h)).json()).toMatchObject({ slug: 'arogya-family-clinic-2' });
    });

    it('lets a clinic choose an address, keeping the old one working', async () => {
        const h = await harness();
        await list(h);
        expect(await (await list(h, { slug: 'arogya' })).json()).toMatchObject({ slug: 'arogya' });
        expect((await page(h, 'arogya-family-clinic')).clinic.slug).toBe('arogya');
        as(h, 'clinic-2');
        const taken = await list(h, { slug: 'arogya' });
        expect([taken.status, await taken.json()]).toEqual([409, { error: 'slug_taken' }]);
    });

    it('limits how many addresses one clinic can claim', async () => {
        const h = await harness();
        for (let i = 1; i <= 5; i++) expect((await list(h, { slug: `arogya-${i}` })).status).toBe(200);
        const more = await list(h, { slug: 'arogya-6' });
        expect([more.status, await more.json()]).toEqual([409, { error: 'slug_limit' }]);
        expect((await list(h, { slug: 'arogya-2' })).status).toBe(200);
    });

    it('holds the limit when addresses are claimed at the same moment', async () => {
        const h = await harness();
        for (let i = 1; i <= 4; i++) await list(h, { slug: `arogya-${i}` });
        const both = await Promise.all([list(h, { slug: 'arogya-5' }), list(h, { slug: 'arogya-6' })]);
        expect(both.map((res) => res.status).sort()).toEqual([200, 409]);
    });

    it('never lets an address look like an issued clinic ID', async () => {
        const h = await harness();
        // IDs are `cln_` and hex; a slug has no underscore, so it cannot shadow one.
        expect((await list(h, { slug: 'cln_0123456789abcdef0123' })).status).toBe(400);
    });

    it('still lists a clinic whose name has no Latin letters', async () => {
        const h = await harness();
        const res = await list(h, { name: 'ஆரோக்யா' });
        expect((await res.json()).slug).toMatch(/^clinic-[0-9a-f]{6}$/);
        expect(slugify('Dr. Á  Clinic!')).toBe('dr-a-clinic');
    });

    it('refuses bad details and addresses the site uses itself', async () => {
        const h = await harness();
        const bad = [
            { slug: 'booking' }, { slug: 'A B' }, { slug: 'slug#x' }, { phone: 'call me' }, { address: 'x'.repeat(201) },
            { hours: [[]] }, { hours: [[['12:00', '09:00']], [], [], [], [], [], []] }
        ];
        for (const extra of bad) expect((await list(h, extra)).status, JSON.stringify(extra)).toBe(400);
    });

    it('is gone once the clinic turns online booking off', async () => {
        const h = await harness();
        await list(h);
        await h.clinicCall('DELETE', '/api/clinic/listing');
        expect((await page(h, 'arogya-family-clinic')).status).toBe(404);
        expect((await page(h, 'nobody')).status).toBe(404);
        expect((await (await h.app.request('/api/clinics')).json()).clinics).toEqual([]);
    });
});

describe('confirming a time', () => {
    const decide = (h: Harness, ref: string, body: Record<string, unknown>) => h.clinicCall('POST', `/api/clinic/bookings/${ref}/decision`, body);
    const status = async (h: Harness, ref: string) => (await h.app.request(`/api/booking/${ref}`)).json();

    it('keeps a confirmed visit until the day after it', async () => {
        const h = await harness();
        const ref = newRef();
        await h.book({ ref, slotId: `${TOMORROW}T10:00` });
        await decide(h, ref, { decision: 'accepted' });
        expect(await status(h, ref)).toMatchObject({ status: 'Accepted', slot: { date: TOMORROW, time: '10:00' }, decidedAt: NOW });
        expect(h.bookings.rows.get(ref)!.expiresAt).toBe(Math.max(NOW + POLICY.requestTtlMs, visitExpiry(TOMORROW)));
    });

    it('gives a call-back the date the clinic sets, however far off, up to 90 days of keeping', async () => {
        const h = await harness();
        const ref = newRef();
        await h.book({ ref, slotId: null });
        await decide(h, ref, { decision: 'accepted', visit: { date: '2026-11-02', time: '11:15' } });
        expect(await status(h, ref)).toMatchObject({ slot: { date: '2026-11-02', time: '11:15' } });
        expect(h.bookings.rows.get(ref)!.expiresAt).toBe(visitExpiry('2026-11-02'));
        h.setNow(visitExpiry('2026-11-02') - 1);
        expect((await h.app.request(`/api/booking/${ref}`)).status).toBe(200);

        const far = newRef();
        h.setNow(NOW);
        await h.book({ ref: far, slotId: null, phone: '9000000001' });
        await decide(h, far, { decision: 'accepted', visit: { date: '2027-12-01', time: '11:15' } });
        expect(h.bookings.rows.get(far)!.expiresAt).toBe(NOW + POLICY.maxVisitKeepMs);
    });

    it('moves the request to another open time and frees the one asked for', async () => {
        const h = await harness();
        const ref = newRef();
        await h.book({ ref, slotId: `${TOMORROW}T10:00` });
        expect((await decide(h, ref, { decision: 'accepted', visit: { date: TOMORROW, time: '10:30' } })).status).toBe(200);
        expect((await h.slots.get(CLINIC_ID, `${TOMORROW}T10:30`))).toMatchObject({ state: 'booked', ref });
        expect((await h.slots.get(CLINIC_ID, `${TOMORROW}T10:00`))!.state).toBe('available');
        expect(await status(h, ref)).toMatchObject({ slot: { date: TOMORROW, time: '10:30' } });
    });

    it('refuses a time another patient holds, leaving the request as it was', async () => {
        const h = await harness();
        const [mine, theirs] = [newRef(), newRef()];
        await h.book({ ref: mine, slotId: `${TOMORROW}T10:00` });
        await h.book({ ref: theirs, slotId: `${TOMORROW}T10:30`, phone: '9000000002' });
        const res = await decide(h, mine, { decision: 'accepted', visit: { date: TOMORROW, time: '10:30' } });
        expect([res.status, (await res.json()).error]).toEqual([409, 'slot_taken']);
        expect(await status(h, mine)).toMatchObject({ status: 'Requested' });
        expect((await h.slots.get(CLINIC_ID, `${TOMORROW}T10:00`))).toMatchObject({ state: 'held', ref: mine });
    });

    it('accepts a time the clinic never published', async () => {
        const h = await harness();
        const ref = newRef();
        await h.book({ ref, slotId: `${TOMORROW}T10:00` });
        expect((await decide(h, ref, { decision: 'accepted', visit: { date: TODAY, time: '18:45' } })).status).toBe(200);
        expect((await h.slots.get(CLINIC_ID, `${TOMORROW}T10:00`))!.state).toBe('available');
    });

    it('refuses a malformed time', async () => {
        const h = await harness();
        const ref = newRef();
        await h.book({ ref });
        expect((await decide(h, ref, { decision: 'accepted', visit: { date: '2026-02-30', time: '10:00' } })).status).toBe(400);
    });
});
