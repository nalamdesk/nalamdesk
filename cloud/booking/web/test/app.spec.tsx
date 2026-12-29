import * as nodeCrypto from 'node:crypto';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { addDays, istToday } from '../src/lib/dates';
import { phoneDigest } from '../src/lib/booking';
import { App } from '../src/App';
import { open } from './sealReference';

const keys = nodeCrypto.generateKeyPairSync('x25519');
const publicRaw = keys.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64');

const hours = [...Array(6).fill([['09:00', '12:30'], ['17:00', '19:30']]), []] as [string, string][][];
const day1 = addDays(istToday(), 1);
const day2 = addDays(istToday(), 2);
const slot = (date: string, time: string) => ({ slotId: `${date}T${time}`, date, time });
const next = [slot(day1, '09:30'), slot(day1, '16:00')];
const slots = [...next, slot(day2, '10:00')];
const arogya = {
    clinicId: 'c1', slug: 'arogya', name: 'Arogya Family Clinic', city: 'Chennai', specialty: 'General Practice', doctor: 'Dr. Priya Raman',
    address: 'Gandhi Nagar, Adyar', phone: '044 5550 0142', hours, online: true, sealingPublicKey: publicRaw, next
};
const kovai = { clinicId: 'c2', slug: 'kovai', name: 'Kovai Child Care', city: 'Coimbatore', specialty: 'Paediatrics', online: false, sealingPublicKey: publicRaw, next: [] };

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

let bookCalls: { headers: Headers; body: any }[];
let bookResponse: () => Response;
let visitResponse: (ref: string) => Response;
let cancelCalls: { sealed: string; sealedTo: string; phoneDigest: string }[];
let cancelResponse: () => Response;
const visit = (ref: string, more: Record<string, unknown> = {}) => ({
    ref, status: 'Requested', clinicName: arogya.name, clinic: arogya, slot: { date: day1, time: '16:00' }, requestedAt: Date.now(), decidedAt: null, ...more
});

beforeEach(() => {
    window.history.replaceState(null, '', '/');
    localStorage.clear();
    bookCalls = [];
    cancelCalls = [];
    cancelResponse = () => json({ status: 'Cancelled' });
    bookResponse = () => json({ ref: 'X', status: 'Requested' }, 201);
    visitResponse = (ref) => json(visit(ref));
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
        if (url === '/api/clinics') return json({ clinics: [arogya, kovai] });
        if (url === '/api/clinics/arogya') return json({ clinic: arogya });
        if (url === '/api/clinics/kovai') return json({ clinic: kovai });
        if (url === '/api/directory/all') return json({ listings: [], more: false });
        if (url === '/api/slots/c1') return json({ slots });
        if (url === '/api/slots/c2') return json({ slots: [] });
        if (url === '/api/book') {
            bookCalls.push({ headers: new Headers(init.headers), body: JSON.parse(String(init.body)) });
            return bookResponse();
        }
        if (url.endsWith('/cancel')) {
            cancelCalls.push(JSON.parse(String(init.body)));
            return cancelResponse();
        }
        if (url.startsWith('/api/booking/')) return visitResponse(url.split('/').pop()!);
        return json({ error: 'unknown_clinic' }, 404);
    }));
});

afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
});

type User = ReturnType<typeof userEvent.setup>;

async function openDetails(user: User, path: string, time: RegExp) {
    window.history.replaceState(null, '', path);
    render(<App />);
    await user.click(await screen.findByRole('button', { name: time }));
    await user.click(screen.getByRole('button', { name: 'Continue' }));
}

async function fillAndSend(user: User) {
    await user.type(screen.getByLabelText('Patient’s name'), 'Asha Raman');
    await user.type(screen.getByLabelText('Phone number'), '+91 98765 43210');
    await user.click(screen.getByRole('checkbox'));
    await user.click(screen.getByRole('button', { name: 'Send request' }));
}

describe('finding a clinic', () => {
    it('filters by name, area or speciality and links each clinic to its page', async () => {
        const user = userEvent.setup();
        render(<App />);
        expect((await screen.findByRole('link', { name: 'Arogya Family Clinic' })).getAttribute('href')).toBe('/arogya');
        await user.type(screen.getByLabelText('Clinic, area or speciality'), 'coimbatore');
        expect(screen.queryByRole('heading', { name: 'Arogya Family Clinic' })).toBeNull();
        expect(screen.getByRole('heading', { name: 'Kovai Child Care' })).toBeTruthy();
        await user.clear(screen.getByLabelText('Clinic, area or speciality'));
        await user.type(screen.getByLabelText('Clinic, area or speciality'), 'dental');
        expect(screen.getByText('No clinic matches your search.')).toBeTruthy();
        await user.clear(screen.getByLabelText('Clinic, area or speciality'));
        await user.click(screen.getByRole('button', { name: 'Paediatrics' }));
        expect(screen.queryByRole('heading', { name: 'Arogya Family Clinic' })).toBeNull();
    });

    it('opens the clinic with the time picked in the list', async () => {
        const user = userEvent.setup();
        render(<App />);
        await user.click(await screen.findByRole('link', { name: /^4:00 pm .* at Arogya Family Clinic$/ }));
        expect(await screen.findByRole('button', { name: /^4:00 pm,/, pressed: true })).toBeTruthy();
        expect(window.location.pathname).toBe('/arogya');
    });

    it('opens on the week of the first open time when this week is full', async () => {
        const later = slot(addDays(istToday(), 9), '11:00');
        const usual = vi.mocked(fetch).getMockImplementation()!;
        vi.mocked(fetch).mockImplementation(async (url, init) => (url === '/api/slots/c1' ? json({ slots: [later] }) : usual(url, init)));
        window.history.replaceState(null, '', '/arogya');
        render(<App />);
        expect(await screen.findByRole('button', { name: /^11:00 am,/ })).toBeTruthy();
    });

    it('says when a clinic is not taking requests', async () => {
        window.history.replaceState(null, '', '/nobody');
        render(<App />);
        expect(await screen.findByRole('heading', { name: 'This clinic is not taking online requests' })).toBeTruthy();
    });
});

describe('booking a visit', () => {
    it('never ticks the consent box by itself', async () => {
        const user = userEvent.setup();
        await openDetails(user, '/arogya', /^4:00 pm,/);
        expect((screen.getByRole('checkbox') as HTMLInputElement).checked).toBe(false);
        await user.click(screen.getByRole('button', { name: 'Send request' }));
        expect(screen.getByText('Enter the patient’s name.')).toBeTruthy();
        expect(screen.getByText('Tick the box so we can send your details to the clinic.')).toBeTruthy();
        expect(bookCalls).toHaveLength(0);
    });

    it('sends only ciphertext and a phone digest, then shows the visit and remembers it without patient details', async () => {
        const user = userEvent.setup();
        await openDetails(user, '/arogya', /^4:00 pm,/);
        await user.type(screen.getByLabelText(/Reason/), 'Fever for two days');
        await fillAndSend(user);

        expect(await screen.findByRole('heading', { name: 'Request sent' })).toBeTruthy();
        const { body, headers } = bookCalls[0]!;
        const wire = JSON.stringify(body);
        for (const secret of ['Asha', '98765', 'Fever']) expect(wire).not.toContain(secret);
        expect(body).toMatchObject({ clinicId: 'c1', slotId: `${day1}T16:00`, sealedTo: publicRaw });
        expect(body.phoneDigest).toMatch(/^[0-9a-f]{64}$/);
        expect(headers.get('x-amz-content-sha256')).toBe(nodeCrypto.createHash('sha256').update(JSON.stringify(body)).digest('hex'));
        expect(JSON.parse(open(body.sealed, keys.privateKey, 'c1', 'booking-request').toString())).toMatchObject({
            v: 1, ref: body.ref, slot: { date: day1, time: '16:00' }, name: 'Asha Raman', phone: '9876543210', reason: 'Fever for two days'
        });
        expect(window.location.pathname).toBe(`/booking/${body.ref}`);
        const stored = localStorage.getItem('nalambook-visits')!;
        expect(stored).toContain(body.ref);
        for (const secret of ['Asha', '98765', 'Fever']) expect(stored).not.toContain(secret);
    });

    it('sends a call-back request with no slot', async () => {
        const user = userEvent.setup();
        visitResponse = (ref) => json(visit(ref, { slot: null, clinicName: kovai.name }));
        await openDetails(user, '/kovai', /Ask for a call/);
        await fillAndSend(user);
        // The details step says "will call you" too, so wait for the page after sending.
        expect(await screen.findByRole('heading', { name: 'Request sent' })).toBeTruthy();
        expect(screen.getByText(/The clinic will call you/)).toBeTruthy();
        expect(bookCalls[0]!.body.slotId).toBeNull();
    });

    it('keeps what was typed when the patient goes back to change the time', async () => {
        const user = userEvent.setup();
        await openDetails(user, '/arogya', /^4:00 pm,/);
        await user.type(screen.getByLabelText('Patient’s name'), 'Ravi');
        await user.click(screen.getByRole('button', { name: 'Change' }));
        await user.click(await screen.findByRole('button', { name: /^9:30 am,/ }));
        await user.click(screen.getByRole('button', { name: 'Continue' }));
        expect((screen.getByLabelText('Patient’s name') as HTMLInputElement).value).toBe('Ravi');
    });

    it.each([
        ['time', /^4:00 pm,/, '4:00 pm'],
        ['call-back', /Ask for a call/, 'The clinic will call you']
    ])('stays on the details step with the chosen %s after a reload', async (_, button, chosen) => {
        const user = userEvent.setup();
        await openDetails(user, '/arogya', button);
        cleanup();
        render(<App />);
        expect(await screen.findByRole('heading', { name: 'Who is the visit for?' })).toBeTruthy();
        expect(screen.getByText(new RegExp(chosen))).toBeTruthy();
    });

    it('shows the times again when the reloaded choice has been taken', async () => {
        window.history.replaceState({ step: 'details', slotId: 'gone' }, '', '/arogya');
        const user = userEvent.setup();
        render(<App />);
        await user.click(await screen.findByRole('button', { name: /^4:00 pm,/ }));
        expect(screen.getByRole('heading', { name: 'Choose a time' })).toBeTruthy();
    });

    it('sends the patient back to pick another time when the slot was just taken', async () => {
        const user = userEvent.setup();
        bookResponse = () => json({ error: 'slot_taken' }, 409);
        await openDetails(user, '/arogya', /^9:30 am,/);
        await fillAndSend(user);
        expect((await screen.findByRole('alert')).textContent).toBe('Someone has just asked for that time. Please pick another.');
        await waitFor(() => expect(screen.getByRole('heading', { name: 'Choose a time' })).toBeTruthy());
    });

    it('reseals to the clinic\'s current key when the computer was replaced after the form opened', async () => {
        const user = userEvent.setup();
        const after = nodeCrypto.generateKeyPairSync('x25519');
        const afterRaw = after.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64');
        bookResponse = () => (bookCalls.length === 1
            ? json({ error: 'clinic_key_changed', sealingPublicKey: afterRaw }, 409)
            : json({ ref: 'X', status: 'Requested' }, 201));
        await openDetails(user, '/arogya', /^9:30 am,/);
        await fillAndSend(user);
        expect(await screen.findByRole('heading', { name: 'Request sent' })).toBeTruthy();
        expect(bookCalls).toHaveLength(2);
        expect(bookCalls[1]!.body.sealedTo).toBe(afterRaw);
    });

    it('says the clinic cannot take requests while its computer is being replaced', async () => {
        const user = userEvent.setup();
        bookResponse = () => json({ error: 'clinic_unavailable' }, 503);
        await openDetails(user, '/kovai', /Ask for a call/);
        await fillAndSend(user);
        expect((await screen.findByRole('alert')).textContent).toContain('setting up a new computer');
    });
});

describe('the visit page', () => {
    it('shows a confirmed visit from the link, with a calendar file and the clinic\'s phone', async () => {
        window.history.replaceState(null, '', '/booking/7k3p9qxa2b4m');
        visitResponse = (ref) => json(visit(ref, { status: 'Accepted', decidedAt: Date.now() }));
        render(<App />);
        expect(await screen.findByText('Confirmed')).toBeTruthy();
        expect(screen.getByRole('heading', { name: /4:00 pm/ })).toBeTruthy();
        expect(screen.getByRole('button', { name: 'Add to calendar' })).toBeTruthy();
        expect(screen.getByRole('link', { name: 'Call' }).getAttribute('href')).toBe('tel:04455500142');
        expect(vi.mocked(fetch)).toHaveBeenCalledWith('/api/booking/7K3P9QXA2B4M', expect.anything());
    });

    it('offers another time when the clinic declines', async () => {
        window.history.replaceState(null, '', '/booking/7K3P9QXA2B4M');
        visitResponse = (ref) => json(visit(ref, { status: 'Declined' }));
        render(<App />);
        expect((await screen.findByRole('link', { name: 'Pick another time' })).getAttribute('href')).toBe('/arogya');
    });

    it('lists the visits saved on this device and forgets one on request', async () => {
        const user = userEvent.setup();
        window.history.replaceState(null, '', '/booking/7K3P9QXA2B4M');
        render(<App />);
        await user.click(await screen.findByRole('button', { name: 'Remove from this device' }));
        expect(window.location.pathname).toBe('/visits');
        expect(screen.getByText('Visits you ask for on this device appear here.')).toBeTruthy();
    });

    it('checks a typed reference and says when there is no such request', async () => {
        const user = userEvent.setup();
        window.history.replaceState(null, '', '/booking');
        visitResponse = () => json({ error: 'unknown_ref' }, 404);
        render(<App />);
        await user.type(screen.getByLabelText('Have a reference?'), '7k3p-9qxa-2b4m');
        await user.click(screen.getByRole('button', { name: 'Check' }));
        expect(await screen.findByRole('heading', { name: 'We could not find that request' })).toBeTruthy();
    });

    it('cancels a visit after asking, telling the clinic in a note only it can open', async () => {
        const user = userEvent.setup();
        window.history.replaceState(null, '', '/booking/7K3P9QXA2B4M');
        let cancelled = false;
        visitResponse = (ref) => json(visit(ref, { status: cancelled ? 'Cancelled' : 'Accepted' }));
        const after = nodeCrypto.generateKeyPairSync('x25519');
        const afterRaw = after.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64');
        cancelResponse = () => {
            if (cancelCalls.length === 1) return json({ error: 'clinic_key_changed', sealingPublicKey: afterRaw }, 409);
            cancelled = true;
            return json({ status: 'Cancelled' });
        };
        render(<App />);
        await user.click(await screen.findByRole('button', { name: 'Cancel visit' }));
        expect(cancelCalls).toHaveLength(0);
        await user.click(screen.getByRole('button', { name: 'Yes, cancel it' }));
        expect(screen.getByRole('alert').textContent).toBe('Enter the phone number you booked with.');
        expect(cancelCalls).toHaveLength(0);
        await user.type(screen.getByLabelText('Phone number you booked with'), '+91 98765 43210');
        await user.click(screen.getByRole('button', { name: 'Yes, cancel it' }));
        expect(await screen.findByRole('heading', { name: 'This visit is cancelled' })).toBeTruthy();
        expect(cancelCalls.map((c) => c.sealedTo)).toEqual([publicRaw, afterRaw]);
        expect(JSON.parse(open(cancelCalls[0]!.sealed, keys.privateKey, 'c1', 'booking-request').toString()))
            .toMatchObject({ v: 1, kind: 'cancel', ref: '7K3P9QXA2B4M', clinicId: 'c1', phone: '9876543210' });
        expect(cancelCalls[0]!.phoneDigest).toBe(await phoneDigest('9876543210'));
    });

    it('keeps the visit when the number is not the one it was booked with', async () => {
        const user = userEvent.setup();
        window.history.replaceState(null, '', '/booking/7K3P9QXA2B4M');
        visitResponse = (ref) => json(visit(ref, { status: 'Accepted' }));
        cancelResponse = () => json({ error: 'wrong_phone' }, 403);
        render(<App />);
        await user.click(await screen.findByRole('button', { name: 'Cancel visit' }));
        await user.type(screen.getByLabelText('Phone number you booked with'), '9000000000');
        await user.click(screen.getByRole('button', { name: 'Yes, cancel it' }));
        expect((await screen.findByRole('alert')).textContent).toBe('That is not the number this visit was booked with.');
        expect(screen.queryByRole('heading', { name: 'This visit is cancelled' })).toBeNull();
    });

    it('asks for a new time as a replacement and leaves the old visit alone', async () => {
        const user = userEvent.setup();
        window.history.replaceState(null, '', '/booking/7K3P9QXA2B4M');
        visitResponse = (ref) => json(visit(ref, { status: ref === '7K3P9QXA2B4M' ? 'Accepted' : 'Requested' }));
        render(<App />);
        await user.click(await screen.findByRole('link', { name: 'Change time' }));
        expect(await screen.findByText(/Your visit stays as it is/)).toBeTruthy();
        await user.click(await screen.findByRole('button', { name: /^9:30 am,/ }));
        await user.click(screen.getByRole('button', { name: 'Continue' }));
        await fillAndSend(user);
        await screen.findByRole('heading', { name: 'Request sent' });
        expect(cancelCalls).toHaveLength(0);
        expect(JSON.parse(open(bookCalls[0]!.body.sealed, keys.privateKey, 'c1', 'booking-request').toString()))
            .toMatchObject({ replaces: '7K3P9QXA2B4M' });
    });
});
