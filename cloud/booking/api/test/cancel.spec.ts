import { describe, expect, it } from 'vitest';
import { CLINIC_ID, harness, newRef, phoneDigest, TOMORROW } from './helpers.js';

type Harness = Awaited<ReturnType<typeof harness>>;

const slotId = `${TOMORROW}T10:00`;
const later = `${TOMORROW}T10:30`;

// The number the harness books with.
const PHONE = '9876543210';
const cancel = (h: Harness, ref: string, sealedTo = h.clinic.publicRaw, phone = PHONE) =>
    h.post(`/api/booking/${ref}/cancel`, { sealed: h.sealFor({ v: 1, kind: 'cancel', ref, clinicId: CLINIC_ID, phone }), sealedTo, phoneDigest: phoneDigest(phone) });
const status = async (h: Harness, ref: string) => (await h.app.request(`/api/booking/${ref}`)).json();
const openTimes = async (h: Harness) => ((await (await h.app.request(`/api/slots/${CLINIC_ID}`)).json()).slots as { slotId: string }[]).map((s) => s.slotId);
const decide = (h: Harness, ref: string, extra: Record<string, unknown> = {}) =>
    h.clinicCall('POST', `/api/clinic/bookings/${ref}/decision`, { decision: 'accepted', ...extra });

describe('cancelling a visit', () => {
    it('frees the time, tells the clinic in a sealed note and can be repeated', async () => {
        const h = await harness();
        const ref = newRef();
        await h.book({ ref, slotId });
        expect(await openTimes(h)).not.toContain(slotId);

        const res = await cancel(h, ref);
        expect([res.status, await res.json()]).toEqual([200, { ref, status: 'Cancelled' }]);
        expect((await status(h, ref)).status).toBe('Cancelled');
        expect(await openTimes(h)).toContain(slotId);
        expect(h.mailbox).toHaveLength(2);
        expect(h.mailbox[1]).toMatchObject({ clinicId: CLINIC_ID, type: 'booking-request' });
        expect(h.rings).toEqual([CLINIC_ID, CLINIC_ID]);

        expect((await cancel(h, ref)).status).toBe(200);
        expect(h.mailbox).toHaveLength(2);
    });

    it('frees the time of a confirmed visit, and the clinic cannot accept it afterwards', async () => {
        const h = await harness();
        const confirmed = newRef();
        await h.book({ ref: confirmed, slotId });
        await decide(h, confirmed);
        await cancel(h, confirmed);
        expect(await openTimes(h)).toContain(slotId);

        const waiting = newRef();
        await h.book({ ref: waiting, slotId });
        await cancel(h, waiting);
        const refused = await decide(h, waiting);
        expect([refused.status, await refused.json()]).toEqual([409, { error: 'already_decided', status: 'Cancelled' }]);
        expect(await openTimes(h)).toContain(slotId);
    });

    it('keeps the visit when the clinic cannot be told', async () => {
        const h = await harness();
        const ref = newRef();
        await h.book({ ref, slotId });
        h.failMailbox();
        expect((await cancel(h, ref)).status).toBe(503);
        expect((await status(h, ref)).status).toBe('Requested');
        expect(await openTimes(h)).not.toContain(slotId);
    });

    it('refuses an unknown reference, a declined request and a note sealed to an old key', async () => {
        const h = await harness();
        expect((await cancel(h, newRef())).status).toBe(404);
        const ref = newRef();
        await h.book({ ref, slotId });
        const old = await cancel(h, ref, Buffer.alloc(32, 1).toString('base64'));
        expect([old.status, await old.json()]).toEqual([409, { error: 'clinic_key_changed', sealingPublicKey: h.clinic.publicRaw }]);
        await h.clinicCall('POST', `/api/clinic/bookings/${ref}/decision`, { decision: 'declined' });
        expect((await cancel(h, ref)).status).toBe(409);
    });

    it('asks for the number the visit was booked with, and stops after ten tries', async () => {
        const h = await harness();
        const ref = newRef();
        await h.book({ ref, slotId });
        await decide(h, ref);
        const wrong = () => cancel(h, ref, h.clinic.publicRaw, '9000000000');

        const refused = await wrong();
        expect([refused.status, await refused.json()]).toEqual([403, { error: 'wrong_phone' }]);
        expect((await status(h, ref)).status).toBe('Accepted');
        expect(h.mailbox).toHaveLength(1);
        for (let i = 1; i < 10; i++) expect((await wrong()).status).toBe(403);

        const locked = await cancel(h, ref);
        expect([locked.status, await locked.json()]).toEqual([429, { error: 'too_many_tries' }]);
        expect((await status(h, ref)).status).toBe('Accepted');
    });

    it('frees the time on a repeat when the first attempt could not', async () => {
        const h = await harness();
        const ref = newRef();
        await h.book({ ref, slotId });
        const release = h.slots.release.bind(h.slots);
        h.slots.release = async () => { throw new Error('down'); };
        expect((await cancel(h, ref)).status).toBe(500);
        h.slots.release = release;
        expect(await openTimes(h)).not.toContain(slotId);
        expect((await cancel(h, ref)).status).toBe(200);
        expect(await openTimes(h)).toContain(slotId);
    });

    it('lets the old visit go only when the clinic confirms the new time', async () => {
        const h = await harness();
        const old = newRef();
        await h.book({ ref: old, slotId });
        await decide(h, old);
        const next = newRef();
        await h.book({ ref: next, slotId: later });
        expect((await status(h, old)).status).toBe('Accepted');

        await decide(h, next, { replaces: old });
        expect((await status(h, old)).status).toBe('Cancelled');
        expect((await status(h, next)).status).toBe('Accepted');
        const open = await openTimes(h);
        expect(open).toContain(slotId);
        expect(open).not.toContain(later);
    });
});
