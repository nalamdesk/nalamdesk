import * as crypto from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { openSealed } from '../cloud/mailboxSeal';
import { BookingInboxService, BookingError, parseBookingPayload, type CloudResponse } from './BookingInboxService';
import { describeUnits, testUnit } from '../testing/twice';

vi.mock('electron-log', () => ({ default: { warn: vi.fn(), error: vi.fn(), info: vi.fn() } }));

const CLINIC = 'clinic-1';
const REF = '7K3P9QXA2B4M';

// Same format as the browser sealer (cloud/booking/web/src/lib/seal.ts).
function seal(plaintext: Buffer, recipientRaw: string, clinicId: string, type: string): string {
    const peer = crypto.createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b656e032100', 'hex'), Buffer.from(recipientRaw, 'base64')]), format: 'der', type: 'spki' });
    const eph = crypto.generateKeyPairSync('x25519');
    const shared = crypto.diffieHellman({ publicKey: peer, privateKey: eph.privateKey });
    const salt = crypto.randomBytes(16);
    const key = Buffer.from(crypto.hkdfSync('sha256', shared, salt, Buffer.from('nalamdesk-mailbox-v1'), 32));
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(Buffer.from(`nalamdesk-mailbox-v1|${clinicId}|${type}`));
    const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    return Buffer.from(JSON.stringify({
        v: 1,
        epk: eph.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64'),
        salt: salt.toString('base64'), iv: iv.toString('base64'), ct: ct.toString('base64'), tag: cipher.getAuthTag().toString('base64')
    })).toString('base64');
}

function setup() {
    const pair = crypto.generateKeyPairSync('x25519');
    const publicRaw = pair.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64');
    const sent: { method: string; path: string; body?: unknown }[] = [];
    let respond: (method: string, path: string) => CloudResponse = () => ({ status: 200, body: {} });
    const saved: any[] = [];
    const statuses: Record<string, string> = {};
    const accepted: { id: string; date: string; time: string }[] = [];
    let saveFails = false;
    const { unit, assertOutsideUnit } = testUnit(() => {
        const before = { saved: saved.length, accepted: accepted.length, statuses: { ...statuses } };
        return () => {
            saved.length = before.saved;
            accepted.length = before.accepted;
            for (const id of Object.keys(statuses)) delete statuses[id];
            Object.assign(statuses, before.statuses);
        };
    });
    const service = new BookingInboxService({
        unit,
        transport: {
            send: async (method, path, body) => {
                assertOutsideUnit();
                sent.push({ method, path, body });
                return respond(method, path);
            },
        },
        key: { clinicId: () => CLINIC, publicKeyRaw: () => publicRaw, privateKey: () => pair.privateKey },
        store: {
            saveAppointmentRequest: (req) => {
                if (saveFails) throw new Error('disk full');
                saved.push(req);
            },
            getAppointmentRequest: (id) => saved.find((r) => r.id === id),
            cancelAppointmentRequest: (id, status = 'cancelled') => { statuses[id] = status; },
            updateAppointmentRequestStatus: (id, status) => { statuses[id] = status; },
            acceptAppointmentRequest: (id, slot) => { accepted.push({ id, ...slot }); statuses[id] = 'accepted'; }
        }
    });
    const booking = (overrides: Record<string, unknown> = {}, clinicId = CLINIC) => seal(Buffer.from(JSON.stringify({
        v: 1, ref: REF, clinicId: CLINIC, slotId: '2026-10-20T10:00', slot: { date: '2026-10-20', time: '10:00' },
        name: 'Asha  Raman', phone: '9876543210', reason: 'Fever', sentAt: '2026-10-19T06:00:00Z', ...overrides
    })), publicRaw, clinicId, 'booking-request');
    return {
        service, sent, saved, statuses, accepted, booking, publicRaw, pair,
        respond: (fn: typeof respond) => { respond = fn; },
        failSaves: () => { saveFails = true; }
    };
}

describeUnits('BookingInboxService', () => {
    it('opens a booking request and saves it under its reference', () => {
        const h = setup();
        expect(h.service.handle({ id: 'm1', type: 'booking-request', sealed: h.booking() })).toBe('saved');
        expect(h.saved).toEqual([{ id: REF, patient_name: 'Asha Raman', phone: '9876543210', date: '2026-10-20', time: '10:00', reason: 'Fever', replaces: null }]);
    });

    it('marks a visit the patient called off', () => {
        const h = setup();
        const note = h.booking({ kind: 'cancel' });
        // Its request is older mail not saved yet, so it waits for it.
        expect(h.service.handle({ id: 'm2', type: 'booking-request', sealed: note })).toBe('retry');
        h.service.handle({ id: 'm1', type: 'booking-request', sealed: h.booking() });
        expect(h.service.handle({ id: 'm2', type: 'booking-request', sealed: note })).toBe('saved');
        expect(h.statuses).toEqual({ [REF]: 'cancelled' });
        expect(h.saved).toHaveLength(1);
    });

    it('ignores a cancellation without the number the visit was booked with', () => {
        const h = setup();
        h.service.handle({ id: 'm1', type: 'booking-request', sealed: h.booking() });
        for (const phone of ['9000000000', undefined]) {
            const note = h.booking({ kind: 'cancel', phone });
            expect(h.service.handle({ id: 'm2', type: 'booking-request', sealed: note })).toBe('dropped');
        }
        expect(h.statuses).toEqual({});
    });

    it('lets the old visit go when the same phone\'s new time is confirmed', async () => {
        const h = setup();
        const old = 'AAAAAAAAAAAA';
        for (const [replaces, phone] of [[old, '9876543210'], [old, '9000000000']]) {
            h.saved.length = 0;
            h.sent.length = 0;
            delete h.statuses[old];
            h.saved.push({ id: old, phone: '9876543210', replaces: null }, { id: REF, phone, replaces });
            await h.service.decide(REF, 'accepted', { date: '2026-10-21', time: '11:00' });
            const same = phone === '9876543210';
            expect((h.sent[0]!.body as { replaces?: string }).replaces).toBe(same ? old : undefined);
            // Another person's reference is not theirs to cancel.
            expect(h.statuses[old]).toBe(same ? 'moved' : undefined);
        }
    });

    it('saves call-back requests with no slot', () => {
        const h = setup();
        h.service.handle({ id: 'm1', type: 'booking-request', sealed: h.booking({ slotId: null, slot: null }) });
        expect(h.saved[0]).toMatchObject({ id: REF, date: null, time: null });
    });

    it('drops items that can never be opened or are for another clinic', () => {
        const h = setup();
        for (const sealed of [h.booking({}, 'clinic-2'), h.booking({ clinicId: 'clinic-2' }), 'garbage']) {
            expect(h.service.handle({ id: 'm1', type: 'booking-request', sealed })).toBe('dropped');
        }
        expect(h.saved).toEqual([]);
    });

    it('leaves an item in the mailbox when saving fails, so the next fetch retries', () => {
        const h = setup();
        h.failSaves();
        expect(h.service.handle({ id: 'm1', type: 'booking-request', sealed: h.booking() })).toBe('retry');
    });

    it('lists the clinic with its sealing key and publishes slots', async () => {
        const h = setup();
        await h.service.enableListing({ name: 'Arogya', city: 'Chennai' });
        expect(h.sent[0]).toEqual({ method: 'PUT', path: '/api/clinic/listing', body: { name: 'Arogya', city: 'Chennai', specialty: undefined, sealingPublicKey: h.publicRaw } });
        h.respond(() => ({ status: 200, body: { published: 2 } }));
        expect(await h.service.publishSlots(['2026-10-20'], [{ date: '2026-10-20', time: '10:00' }, { date: '2026-10-20', time: '10:30' }])).toBe(2);
        h.respond(() => ({ status: 401, body: { error: 'bad_signature' } }));
        await expect(h.service.disableListing()).rejects.toMatchObject({ code: 'bad_signature' });
    });

    it('reports a decision to the cloud before recording it locally', async () => {
        const h = setup();
        h.respond(() => ({ status: 200, body: { ref: REF, status: 'Accepted' } }));
        await h.service.decide(REF, 'accepted');
        expect(h.sent[0]).toEqual({ method: 'POST', path: `/api/clinic/bookings/${REF}/decision`, body: { decision: 'accepted' } });
        expect(h.statuses[REF]).toBe('accepted');
        await h.service.decide(REF, 'declined');
        expect(h.statuses[REF]).toBe('rejected');
    });

    it('books the appointment with an acceptance, and once more when only the cloud saw it', async () => {
        const h = setup();
        h.respond(() => ({ status: 200, body: { ref: REF, status: 'Accepted' } }));
        await h.service.decide(REF, 'accepted', { date: '2026-10-20', time: '10:00' });
        expect(h.accepted).toEqual([{ id: REF, date: '2026-10-20', time: '10:00' }]);
        expect(h.sent[0]!.body).toEqual({ decision: 'accepted', visit: { date: '2026-10-20', time: '10:00' } });

        // A crash after the cloud accepted: the retry finds it already accepted
        // there and still books it here (the store ignores a repeat).
        h.respond(() => ({ status: 409, body: { error: 'already_decided', status: 'Accepted' } }));
        await h.service.decide(REF, 'accepted', { date: '2026-10-20', time: '10:00' });
        expect(h.accepted).toHaveLength(2);
        expect(h.statuses[REF]).toBe('accepted');
    });

    it('does not record a decision the cloud refused', async () => {
        const h = setup();
        h.respond(() => ({ status: 409, body: { error: 'slot_lost' } }));
        await expect(h.service.decide(REF, 'accepted')).rejects.toMatchObject({ code: 'slot_lost' });
        h.respond(() => ({ status: 404, body: { error: 'unknown_ref' } }));
        await expect(h.service.decide(REF, 'accepted', { date: '2026-10-20', time: '10:00' })).rejects.toMatchObject({ code: 'expired' });
        expect(h.statuses).toEqual({});
        expect(h.accepted).toEqual([]);
        await expect(h.service.decide('not-a-ref', 'accepted')).rejects.toBeInstanceOf(BookingError);
    });

    it('syncs the local status when the request was already decided elsewhere', async () => {
        const h = setup();
        h.respond(() => ({ status: 409, body: { error: 'already_decided', status: 'Declined' } }));
        await expect(h.service.decide(REF, 'accepted')).rejects.toMatchObject({ code: 'already_decided' });
        expect(h.statuses[REF]).toBe('rejected');
    });
});

describe('payload checks', () => {
    it('rejects a slot that does not match its ID, or a bad phone', () => {
        const pair = crypto.generateKeyPairSync('x25519');
        const base = { v: 1, ref: REF, clinicId: CLINIC, name: 'A', phone: '9876543210' };
        expect(() => parseBookingPayload(Buffer.from(JSON.stringify({ ...base, slotId: '2026-10-21T10:00', slot: { date: '2026-10-20', time: '10:00' } })), CLINIC)).toThrow('bad_slot');
        expect(() => parseBookingPayload(Buffer.from(JSON.stringify({ ...base, phone: '123' })), CLINIC)).toThrow('bad_contact');
        expect(() => openSealed(Buffer.from('{"v":2}').toString('base64'), pair.privateKey, CLINIC, 'booking-request')).toThrow('Unsupported');
    });
});
